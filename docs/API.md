# WaveKit API Reference

WaveKit exposes a REST API and WebSocket endpoint for control and real-time monitoring.

## Find an API by task

For commands you can run in order, see the [curl guide](AGENTS-API.md).
To look up a route, search this page for its path, such as `/api/scanner/jobs`.

| I want to… | Start here |
| --- | --- |
| Connect a client | [Base URL](#base-url) · [API discovery and OpenAPI](#get-api) · [Enums](#get-apienums) · [WebSocket connection](#connection) |
| Sign in | [Protected mode](#protected-runtime-opt-in) · [Bootstrap](#access-bootstrap) · [Browser pairing](#browser-pairing-for-a-web-origin) · [Machine token](#automation-and-agents) |
| Manage access | [Paired devices](#paired-devices) · [Manage devices by machine token](#machine-access-to-devices) · [Rotate a credential](#credential-rotation) |
| Check station health | [Health checks](#rest-endpoints) · [Status](#get-apistatus) · [Agent status](#get-apiagentstatus) · [Diagnostics](#get-apidiagnostics) |
| Investigate dropped samples | [Resources and backpressure](#get-apiresources-apiresourcescontainer-and-apiresourcesbackpressure) · [Fanout](#get-apitelemetryfanout) · [Receiver hosts](#get-apiresourcessdr-hosts) · [Link quality](#get-apiresourceslink-quality) |
| Connect a receiver | [Sources](#sources) · [Add](#post-apisources) · [Pause or resume](#post-apisourcesidpause-and-post-apisourcesidresume) · [Capabilities](#receiver-capabilities) · [IQ buffering](#network-iq-burst-buffering) |
| Set up the station | [Location](#station) · [Regional defaults](#regional-display-registry) · [Band plans and presets](#band-plans) · [Import a band plan](#import-a-band-plan) |
| Tune a radio | [Tuner state](#tuner) · [Tune](#post-apitunersourceidtune) · [Temporary tune](#temporary-tune) · [Gain and sample rate](#additional-tuner-endpoints) · [Per-band gain](#per-band-gain-get-and-put-apituner-band-gain) · [Relay](#tuner-relay) |
| Capture IQ samples | [Snapshot](#current-window-iq-snapshot) · [Named capture](#named-iq-captures) · [Automatic replay](#iq-capture-on-detection) · [Scanner burst files](#get-apiscannercaptures) |
| Listen live | [Live audio](#live-audio) · [Change settings](#patch-apilive-audioconfig) · [Engine and tone](#live-audio-engine-and-tone) · [Digital voice](#digital-voice) · [Raw audio playback](#audio-streaming) |
| Run a decoder | [Decoders](#decoders) · [Types](#get-apidecoderstypes) · [Start](#post-apidecodersidstart) · [Settings](#get-apidecodersidsettings) · [Log](#get-apidecodersidlog) · [Efficiency](#get-apidecodersefficiency) |
| Scan a band | [Scanner](#scanner) · [Preview a plan](#post-apiscannerplan) · [Start a job](#post-apiscannerjobs) · [Job hits](#get-apiscannerjobsidhits) · [Sweep progress](#sweep-progress) |
| Identify a signal | [Look up a frequency](#get-apiidentify) · [Run a live test](#post-apiscanneridentify) · [Wait for a transmission](#wait-for-a-signal) · [Discoveries](#get-apiscannerdiscoveries) · [Evidence](#scanner-evidence-and-activity) |
| Draw a waterfall | [Spectrum](#spectrum) · [Occupancy](#get-apispectrumoccupancy) · [Profile](#spectrumprofile) · [Frames](#spectrumframe) |
| Track stations and vehicles | [Aircraft](#aircraft) · [Aircraft identity](#aircraft-identity) · [Vessels](#vessels) · [APRS](#aprs) · [Mesh](#mesh) · [Coverage](#coverage) |
| Search past reception | [Activity](#activity) · [Events](#get-apiactivity) · [Trails](#get-apiactivitytrails) · [Band map](#get-apiactivitybandmap) · [Timeline](#get-apiactivitytimeline) · [Transmissions](#transmissions) |
| Play or keep a recording | [Recordings](#recordings) · [Download](#get-apirecordingsidfile) · [Keep or delete](#put-and-delete-apirecordingsidkeep-delete-apirecordingsid) · [Recorder decisions](#get-apiscannerrecorderdecisions) |
| Manage saved data | [Storage](#storage) · [Saved frequencies and preferences](#operator-data) · [Export configuration](#config-export) · [Activity retention](#retention) |
| Follow live updates | [WebSocket API](#websocket-api) · [Subscribe](#subscribe) · [Server messages](#server-messages) · [Activity replay](#websocket) |
| Diagnose a failed request | [Error responses](#error-responses) · [Validation](#validation-errors) · [Scanner errors](#scanner-and-spectrum-codes) · [Rate limiting](#rate-limiting) · [CORS](#cors) |

## Automation and agents

Protected APIs accept the machine credential in `Authorization: Bearer <token>`.
It is provisioned by the local `node dist/access-command.js setup` command with the
core stopped (see [protected local setup](LOCAL-SETUP.md#protected-mode-locally)).
Copy it into a file for an agent with `machine-token`, run on the host against the
private state directory, or in a one-off container with that directory mounted
([Docker](DOCKER-SETUP.md#protected-runtime-deployment)). No container shell is needed,
and the core may be running:

```sh
node dist/access-command.js machine-token --private-directory "$PRIVATE_DIRECTORY" --out "$HOME/.config/wavekit/machine-token"
install -m 600 /dev/null "$HOME/.config/wavekit/machine-token.header"
printf 'Authorization: Bearer %s\n' "$(cat "$HOME/.config/wavekit/machine-token")" > "$HOME/.config/wavekit/machine-token.header"
curl --fail --header "@$HOME/.config/wavekit/machine-token.header" "$API_ORIGIN/api/agent/status"
```

`curl --header @file` reads the header from a private file, so the token never reaches a command
line or `ps`; `printf` is a shell builtin, so neither does the line that writes it. Write the header
file again after every rotation.

The command creates the file with mode `0600` and never prints the credential.
The file's directory must already exist, must not be writable by group or others,
and must lie outside the private directory. An existing file is refused; `--replace`
overwrites it only when it is your own `0600` regular file (not a link). The file is
written inside the directory the command checked, even if its path is swapped for a
link meanwhile; if the path no longer names that directory, or names the private
directory, the command removes what it wrote and refuses. Keep the file private and
never put the credential into URLs or logs.

There is no HTTP route that issues or exports a machine credential, and the file
holds the same single credential as the private directory: it is not a separate
grant. It survives core restarts and image recreates while the private directory
persists. Revoking is rotating:
`node dist/access-command.js rotate-credential --private-directory ABS` (core
stopped) revokes it and every copy; run `machine-token --replace` afterwards to
refresh the agent's file. Pass `--keep-sessions` to retain remembered browsers.
Browser pairing issues a browser session, not a machine token. An agent without
access to private host state must receive the file securely from the administrator.
Machine requests need the configured Host/Origin policy; do not send a browser
cookie alongside the bearer credential.

In [legacy mode](#protected-runtime-opt-in), the default, the core checks no
credential and ignores this header. The [Host and Origin checks](#cors)
still apply to scripts and the CLI. The full flow (mint, store, use, rotate, and
what a client sees meanwhile) is in
[Get a machine token](AGENTS-API.md#get-a-machine-token).

For a one-request overview of the receiver, read
[`GET /api/agent/status`](#get-apiagentstatus).
Task recipes (tune, gain, decoders, activity, IQ capture) are in
[Driving WaveKit from an agent](AGENTS-API.md).

### Tuner commands during a sample-rate restart

REST tuner mutations for each source are FIFO (scanner, relay and live-demod
retunes are not queued),
including frequency proof writes and bulk updates. A changed sample rate is flushed
to the receiver, then its connection is deliberately reopened using the existing
reconnect path. [`POST /api/tuner/:sourceId/tune`](#post-apitunersourceidtune) sets rate, centre and
gain in one call and waits for this for you. `POST /api/tuner/:sourceId/sample-rate` returns success only after the
source is writable and delivering IQ again; queued commands then run in order.
An unchanged rate needs no restart. Recovery requires the new connection’s first
IQ payload so reconnect tuning
restoration runs before queued commands. It does not prove the receiver has
achieved a measured sample rate.

Recovery waits at most 9 seconds from the rate write: first-retry equal-jitter
backoff is at most `2^1 × 2 s = 4 s`, plus the 5-second connection timeout. At the
bound the response is 503 with code `SOURCE_RECONNECTING`, a retry message and
`Retry-After: 1`. The normal reconnect loop continues. A subsequent request can
succeed once connected; while still disconnected it receives the same retry error.
Other disconnects continue to fail immediately (`SOURCE_DISCONNECTED`); they do
not authorize delayed commands. Queued commands whose recovery wait times out are
not applied later. A 503 after a sample-rate change does not mean the rate was rejected: the
write may already have reached the receiver. Reconnect restoration retains
accepted tuner state. A decoder policy's original sample rate also survives a
commanded recovery, so leaving its required tuning range restores that rate.
An unplanned disconnect, source removal, or failed commanded recovery clears the
policy record. Recovery expiry clears it even if the replacement connects without
supplying IQ; later IQ does not restore the expired record.

Command execution has a separate 9-second deadline (`TUNER_COMMAND_TIMEOUT`,
503 with `Retry-After: 1`); expired commands cannot apply late writes. Hooks that
await a nested command for the same source run it within the parent's cancellation
signal and deadline, without adding another queue entry or timeout. Each source
retains at most 16 commands (one executing plus 15 waiting). Overflow returns
503 `TUNER_QUEUE_FULL` with `Retry-After: 1`. Missing or removed tuner sources
return 404 `TUNER_SOURCE_NOT_FOUND`; disconnected sources return 503
`SOURCE_DISCONNECTED`. Commanded reconnects return 503 `SOURCE_RECONNECTING`
with `Retry-After: 1` when recovery exceeds its deadline.

### Current-window IQ snapshot

`POST /api/sources/:sourceId/iq-snapshot` accepts:

```json
{ "seconds": 1, "format": "cu8" }
```

`seconds` is 0.1 through 10 inclusive. Optional `centerHz` must equal the source's
current center frequency; otherwise the response is 409
`IQ_SNAPSHOT_CENTER_MISMATCH`. This captures the next arriving IQ window without
retuning. The source must be connected with known center, IQ kind and `U8_IQ`
format. Unsupported sources return 409; missing sources 404; disconnected sources
503 `SOURCE_DISCONNECTED`; a source whose receiver feed is paused (or still resuming)
503 `SOURCE_PAUSED` with `message` "The receiver feed is paused; resume it first"
(see [pause and resume](#post-apisourcesidpause-and-post-apisourcesidresume));
invalid bodies 400. Authorization matches recording downloads and scanner
captures: protected admission, mutation authorization for this POST (including
browser CSRF), and a revocable download lease. Missing credentials return 401;
forbidden requests return 403.

The binary response is `application/octet-stream` with
`Content-Disposition: attachment; filename="snapshot.cu8"`, `Content-Length`,
`Cache-Control: no-store`, `X-WaveKit-Center-Hz`, `X-WaveKit-Sample-Rate`, and
`X-WaveKit-Start-Time` (UTC time of the first delivered chunk). Bytes are interleaved
unsigned 8-bit I and Q. Length is `round(seconds × sampleRate) × 2`, capped at
`10 × 2,400,000 × 2 = 48,000,000` bytes; at higher rates the cap shortens the window.
Only one snapshot can run per process; another receives 429 `IQ_SNAPSHOT_BUSY`.

The fanout never waits for a snapshot client. Response buffering is capped at
2,000,000 bytes (approximately `2,000,000 / (2,400,000 × 2) = 417 ms` at
2.4 Msps); exceeding the cap aborts and detaches the branch. During capture, a
continuously undrained response also aborts after one second (twice that buffer duration,
rounded up to a whole second). Additional source chunks do not reset that timer. A completed capture detaches
immediately; its buffered tail gets at most the requested duration (up to 10 seconds)
to finish before the transport closes and releases the slot.
Fanout congestion also aborts the download. Source removal, disconnect,
tuning/capability change, lease revocation or client closure also aborts it.
Silent input times out after twice the
requested duration (at most 20 seconds). An aborted download may already have 200
headers: clients must reject incomplete bodies against `Content-Length`.

The snapshot endpoint is mounted when protected access and source fanout routing
are configured. An already aborted download request returns `REQUEST_ABORTED`
(status 499 when a response is still possible), rather than an authentication error.

### Named IQ captures

`POST /api/iq/captures` stores whole seconds of the current tuning as a named CU8 file in the
private state directory (`<stateDir>/iq-captures`, mode `0700`, files `0600`):

```json
{ "name": "test-capture", "seconds": 2 }
```

`name` is 1 to 64 characters of `a-z`, `0-9`, `-` and `_`, starting with a letter or digit
(no dot, slash or upper case, so it is never a path), and must be unused: 409
`IQ_CAPTURE_EXISTS`. `seconds` is an integer from 1 to 10. `sourceId` is optional while one
source is configured, required (400 naming `sourceId`) with more. The source must be connected
(503 `SOURCE_DISCONNECTED`) and deliver `U8_IQ` with a known center at most 3,200,000
samples per second (409 `IQ_CAPTURE_UNSUPPORTED`); missing sources are 404. One capture runs
per source at a time: another answers 409 `IQ_CAPTURE_BUSY`. Captures never tune, pause or
slow the source.

A capture is `seconds × sampleRate × 2` bytes, at most `10 × 3,200,000 × 2 = 64,000,000`.
Before it starts, the stored captures plus every running capture must fit
`8 × 64,000,000 = 512,000,000` bytes and 32 captures, else 507 `IQ_CAPTURE_QUOTA`; and the
filesystem must keep 268,435,456 bytes (256 MiB) available after it and the bytes every other
running capture has still to write, else 507 `IQ_CAPTURE_DISK_FULL`. Admissions and completions
are checked one at a time, so concurrent requests on different sources never overrun either
bound. A source change (retune, rate change, disconnect) while the request is being admitted
answers 409 `IQ_CAPTURE_SOURCE_CHANGED`: nothing was written, so retry. The answer is 201 once the file is complete, with the stored metadata:
`name`, `sourceId`, `format` (`"cu8"`), `centerHz`, `sampleRate`, `gain` (tenths of a dB, null
under AGC or when unknown), `startedAt` (UTC time of the first stored chunk), `durationS`
and `bytes`.

Data is written chunk by chunk; at most 4,000,000 bytes (625 ms at 3.2 Msps) wait for the
disk, past that the capture stops. A source change (retune, rate change, also when only seen as
changed caps right before the first stored sample), disconnect or
removal, a silent source (twice the requested duration), fanout congestion, client
disconnect, lease revocation or shutdown also stop it: the partial file is removed and the
answer, when one can still be sent, is 503 `IQ_CAPTURE_INTERRUPTED`. At the first use after a
restart WaveKit removes only what a crash of its own leaves: `<name>.cu8.partial`,
`<name>.json.partial`, and `<name>.cu8` with no `<name>.json` beside it. Other files in the
capture directory are never touched. A `<name>.json` that is not valid capture metadata, or
that WaveKit cannot read (for example its permissions), is not listed, but its name stays taken (409 `IQ_CAPTURE_EXISTS`) and the size of its
`<name>.cu8` counts in `usedBytes` and toward the quota until you delete that name.

`GET /api/iq/captures` lists whole captures newest first:
`{ captures, usedBytes, quotaBytes, maxCount }`. `GET /api/iq/captures/:name` downloads the
file (`application/octet-stream`, `Content-Disposition: attachment; filename="<name>.cu8"`,
`Content-Length`, `X-WaveKit-Center-Hz`, `X-WaveKit-Sample-Rate`, `X-WaveKit-Start-Time`).
`DELETE /api/iq/captures/:name` answers 204, or 409 `IQ_CAPTURE_BUSY` while that name is being
captured. An unknown or malformed name is 404 `IQ_CAPTURE_NOT_FOUND`. Error bodies carry
fixed text only (`error`, `code`, `message`), never the name or a path.

Authorization matches the IQ snapshot: the routes mount only with protected access, every
route takes mutation authorization (browser CSRF included), and the capture and the download
hold a revocable lease. Missing credentials return 401, forbidden requests 403. The DTOs are
`IqCapture`, `IqCaptureList` and `IqCaptureRequest` in `@wavekit/api-types`; recipes are in
[Driving WaveKit from an agent](AGENTS-API.md).

## Base URL

- **REST API**: `http://localhost:9000`
- **WebSocket**: `ws://localhost:9000/ws`
- **Audio Stream**: `tcp://localhost:8080`
- **Live Audio Stream**: `http://localhost:8081/stream` (raw PCM) and `http://localhost:8081/stream.wav` (WAV-wrapped)
- **Digital voice audio**: `http://localhost:8082/stream` and `/stream.wav`
- **Interactive API explorer** (OpenAPI): `http://localhost:9000/docs`

Port 9000 is the API port: the schema default, `config/default.yaml` and every shipped Docker
and local configuration (`config/docker.yaml`, `config/local.yaml`) use it.

In the examples, `<pi-address>` stands for your own receiver's address (an `rtl_tcp` or
rtlmux host), and
`192.0.2.x` addresses are from the range reserved for documentation.

## Protected runtime (opt-in)

Legacy mode remains the default. Protected mode loads provisioned private access
state before creating listeners. It mounts one shared session and connection-lease
authority across the API, analog audio and digital audio boundaries. Missing,
malformed or busy private state fails startup; it never falls back to legacy mode.

A local HTTP configuration uses explicit loopback bindings and three distinct
ports. For example (merge these fields with your normal configuration):

```yaml
api: { host: "127.0.0.1", port: 9000 }
liveDemod: { httpPort: 8081 }
digitalVoice: { httpPort: 8082 }
access:
  mode: protected
  listenerScheme: http
  exposure: local-http
  allowedAuthorities: ["127.0.0.1:9000"]
  allowedOrigins: ["http://127.0.0.1:9000"]
  audio:
    analog:
      allowedAuthorities: ["127.0.0.1:8081"]
      bindHost: "127.0.0.1"
    digital:
      allowedAuthorities: ["127.0.0.1:8082"]
      bindHost: "127.0.0.1"
  publicOrigins:
    api: "http://127.0.0.1:9000"
    analogAudio: "http://127.0.0.1:8081"
    digitalAudio: "http://127.0.0.1:8082"
  healthProbe:
    target: "http://127.0.0.1:9000"
    host: "127.0.0.1:9000"
```

Supply the absolute private directory separately through
`WAVEKIT_ACCESS_PRIVATE_DIRECTORY`. It is not a public configuration field.
Provision it while the core is stopped with `pnpm access --help` (or
`node dist/access-command.js --help` for the complete command syntax). Setup
prints a public access plan; enabling runtime protection requires the explicit
configuration above. The normal build preserves `index.js`, `spectrum-worker.js`
and `access-command.js`.

Public/browser origins use one canonical hostname and scheme with canonical ports
(default port 80 or 443 is omitted).
Named audio authorities are independent of the API allowlist. Direct HTTP requires
matching loopback address families and configured ports; `localhost` requires
IPv4 backend bindings. LAN origins require `listenerScheme: https` and
`exposure: tls-termination`, with independently configured loopback HTTP backends.
The process does not implement TLS or infer proxy trust from forwarded headers.
`exposure: container-loopback` (explicit, `listenerScheme: http` only) binds the
API and both audio listeners on `0.0.0.0` inside a container whose ports are
published to the host's `127.0.0.1`; every origin and authority stays loopback
as under `local-http`. See
[Protected mode in Docker without a forwarder](DOCKER-SETUP.md#protected-mode-in-docker-without-a-forwarder).
See [protected deployment constraints](DOCKER-SETUP.md#protected-runtime-deployment)
for required proxy, private-volume and probe checks.

Each listener admits only the Host values in its own allowlist, so the API (HTTP and
`/ws`) and the audio ports each want their own exact `host:port`, and a `localhost`
spelling of an allowed `127.0.0.1` authority is refused with 403 `HOST_FORBIDDEN`. The
access runtime has one opt-in rule for `local-http` deployments
(`loopbackHostFromLoopbackPeer`): every listener then also admits a loopback Host
(`127.0.0.1`, `localhost` or `[::1]`, any port) when the TCP peer itself is a loopback
address. A remote peer gains nothing from it, a DNS-rebinding name is never a loopback
Host, and Origin, CSRF and credential checks are unchanged. It is not set under
`container-loopback`, where the peer address seen in the container cannot tell a local
client from a remote one, and the core does not yet expose it as a configuration key;
the runtime refuses it under any exposure but `local-http` (`ACCESS_CONFIG_INVALID`).
Do not enable it behind a same-host reverse proxy either: the proxy forwards from a
loopback peer, often with a loopback Host, so every client behind it would look local
to this rule.

The root policy runs before routes, documentation and CORS plugins. Only the exact
credential-free `GET /health`, validated preflight and explicitly mounted exact
`GET`/`HEAD /api/access/bootstrap` are public; status, unknown
routes and documentation require admission. Machine clients use the canonical
Bearer credential. Browser pairing creates the shared host cookie, with allowed
Origin and CSRF proof required for unsafe cookie-authenticated requests. WS
adoption happens before subscriber registration. Passive WS/audio/download traffic
does not renew the rolling session deadline; refresh does so only after durable
persistence completes.

Protected analog PCM/WAV, digital voice and scanner recording/evidence/capture
streams admit before producers or streaming headers. Session expiry, revocation,
storage failure and transport closure release their leases and producer resources.
Async downloads recheck admission after lookup. Browser logout leaves machine
streams and RF jobs independent. Protected mode suppresses raw audio TCP and the
RTL-TCP relay; there is no raw-stream authentication exception. Independently,
enabled implicit relay configuration requires a configured shared source; an
explicit dedicated source remains supported in legacy mode.

Denials retain safe stable codes: 401 requests pairing or credential recovery,
403 requires correcting Origin/Host/CSRF context, 429 requires bounded retry using
`Retry-After` when present, and 503 indicates unavailable access/storage/service.
Malformed requests return 400. Protected root errors and request logs omit raw URLs,
credentials and validation payloads. Clients must reconcile uncertain mutation
outcomes rather than automatically replay RF operations.

### Access bootstrap

Protected composition with configured canonical public mapping mounts explicit
`GET` and `HEAD /api/access/bootstrap`. The closed version-1 `AccessBootstrapDto`
contains `apiOrigin`, API-derived `webSocketUrl`, named `analogAudioOrigin` and
`digitalAudioOrigin`, `access` (protected mode, sessionAvailable, pairingAvailable),
and `capabilities` (analogAudioAvailable, digitalAudioAvailable,
operatorDataAvailable). These flags reflect current mounted/healthy services and
running audio independently; URLs describe configured destinations, not RF readiness
or reachability. Projection is an explicit allowlist with a 4096-byte JSON budget.
The internal `ApiServer.getAccessBootstrap()` remains its composition source.

This public read validates the original exact method/path, Host, Origin and raw
headers. Queries, normalized path variants, upgrades and ambiguous credentials are
rejected; an unambiguous invalid credential does not authenticate this read or
prevent discovery. It creates no principal, lease, cookie or renewal. Responses use
`Cache-Control: no-store` and the existing explicit-origin CORS boundary; preflight
remains separate. HEAD has the GET status/representation headers and no wire body.
Legacy mode leaves the route absent. Protected composition without public mapping
uses ordinary admission before an absent-route response; an installed unavailable,
stopping or faulty provider returns fixed `503 ACCESS_UNAVAILABLE`. A bootstrap
401 therefore cannot establish mounted pairing/session services or unlock controls.
`/health` contains no bootstrap metadata. Clients must trust the configured canonical
target before accepting these facts; real browser cookie/CORS/TLS/proxy recovery and
exposure acceptance remain separate gates.

### Paired devices

`GET` and `HEAD /api/access/devices` require a current browser session. Machine
credentials are rejected with 403, including when accompanied by a session cookie;
missing/expired/revoked sessions return 401 and unavailable storage/clock authority
returns safe 503. The closed `AccessDevicesDto` is `{ devices: AccessDeviceDto[] }`:
each row contains only `deviceId`, `createdAt`, `renewedAt`, `expiresAt` (integer
milliseconds), `current`, and `name`, `kind` and `lastSeenAt`, each null until
set. It lists unexpired remembered sessions, not online presence, with exactly one
current requester and at most the configured cap (maximum 32). Rows sort by creation
time, then ASCII device ID. No credentials or private session records are exposed.

`name` and `kind` are set only by an operator (below); they are never derived from a
user agent, address or other fingerprint. `lastSeenAt` is the start of the UTC hour
(integer milliseconds) of the device's latest authenticated HTTP or WebSocket
admission, null until the first one after the upgrade. It is the hour of the last use,
not presence. It is written through the session mutation queue at most once per device
per UTC hour (at most 32 × 24 = 768 writes a day), never by the inventory read itself
and never by machine credentials. Admission does not wait for that write and a failed
write never fails the request; it leaves the committed state unchanged and is counted
and logged at most once a minute. A later session mutation of the same request
(refresh, logout, label, revoke) shares the queue, so it runs after a last-seen write
already queued. The private session snapshot is version 2; a version 1 snapshot loads
with null labels and is written as version 2 on the next commit. An older WaveKit
refuses a version 2 snapshot and fails closed.

Rolling back to a core older than 2026-10-13: the older core refuses the state file and
protected access stays unavailable until it is fixed. The machine token is in the
unchanged outer envelope (`machineToken`), so it survives if only the inner `sessions`
object is rewritten as version 1. With the core stopped, in the private directory:
`jq '.sessions |= (.version = 1 | .sessions |= map(del(.name, .kind, .lastSeenAt)))'
access-state.json > access-state.json.v1`, then `chmod 600 access-state.json.v1` and
`mv access-state.json.v1 access-state.json`. Device labels and last-seen hours are
lost; remembered browsers and the machine token are kept. Without that rewrite the
alternative is re-provisioning, which issues a new machine token. Update the CLI with
the core: a CLI from before the 2026-10-13 core reading the credential with `--credential-format
access-state` (the default) refuses a version 2 snapshot (`ACCESS_CREDENTIAL_UNAVAILABLE`);
`--credential-format token` with an exported token file is not affected.

`POST /api/access/devices/label` with `{ "deviceId", "name"?, "kind"? }` labels a
remembered device. At least one of `name` and `kind` is required; `null` clears a field
and an absent key keeps it. `name` is 1–64 characters with no leading or trailing
whitespace (it is not trimmed for you; such a name is a 400), at most 128
UTF-8 bytes, with no C0/C1 control or bidirectional-override characters. `kind` is one
of `browser`, `phone`, `tablet`, `desktop`, `cli`, `other`. The route has the same
session, CSRF, Origin and exact-target admission as `POST /api/access/devices/revoke`;
the body is parsed before the mutation is queued, and the label is persisted before
the answer. The answer is `{ "updated": true | false }` (false for an unknown or expired
device). A label queued behind the revocation of the requester's own session answers
401 `AUTH_REQUIRED`. Machine routes do not label.

`POST /api/access/devices/revoke-all` (no body) signs out every paired browser, including the
one that asks, with the same session, CSRF and Origin admission. It answers
`{ "revoked": true }` and clears the session cookie; each browser must pair again.

The inventory reauthorizes the original request immediately before a synchronous,
one-clock committed-map snapshot and rechecks availability after the clock callback.
Pending create/refresh/revoke persistence remains invisible until commit. Reads do
not wait for the mutation queue, renew, prune, persist or migrate. Existing pairing,
refresh/logout/revoke permissions and bounded flow/drain ownership remain unchanged;
capacity denial returns 429. GET/HEAD use safe serializers, no-store and the existing
origin policy, with no HEAD wire body. Informational success grants no RF operation.

### Machine access to devices

`GET` and `HEAD /api/access/machine/devices`, `POST /api/access/machine/devices/revoke`,
and `POST /api/access/machine/devices/revoke-all` are exact machine-bearer routes.
They use the same Host, Origin and bearer checks as `POST /api/access/pairing-codes`.
A browser cookie is never sufficient and is never issued or renewed. CSRF is not
required for a machine bearer. A cookie request that fails the existing cookie
boundary (safe-read or CSRF) is denied there first (`ORIGIN_FORBIDDEN` on a safe
read that lacks Origin and a qualifying `Sec-Fetch-Site`, or `CSRF_REQUIRED` on
an unsafe method). A session principal that passes that boundary returns 403
`MACHINE_REQUIRED`. A cookie alongside a valid bearer is ignored. Missing or
invalid bearers return 401 `AUTH_REQUIRED`. The wrong Host or a present disallowed
Origin keeps the existing 403. Queries, encoded paths and non-HTTP transports
return 400.

The list reuses each `AccessDeviceDto` row (`deviceId`, `createdAt`, `renewedAt`,
`expiresAt`, `current`, `name`, `kind`, `lastSeenAt`) but is not the browser `AccessDevicesDto`: a machine
principal is not a remembered browser, so every `current` value is false and the
list may be empty. Rows are the unexpired committed sessions, sorted by creation
time then ASCII device ID, at most 32. An empty inventory is 200 `{ "devices": [] }`,
not a 401. Reads do not queue, renew, prune or persist. Pending mutations stay
invisible until commit. HEAD matches GET status and headers and has no wire body.

Revoke accepts the same strict `{ "deviceId" }` body as the session revoke route and
returns `{ "revoked": true | false }`. Revoke-all returns `{ "revoked": true }`.
Both call the session revoke path, so that device's live WS and audio leases close,
and a persistence failure fail-closes the authority with 503 `ACCESS_UNAVAILABLE`
instead of reporting success. No response sets a cookie. Authenticated machine
attempts use a separate budget with the same limits as pairing redemption: 5 per
minute for each connection address, 60 per minute globally, and 128 address
buckets. Excess attempts return 429 `MACHINE_RATE_LIMITED` with `Retry-After: 60`.

### Credential rotation

The offline `rotate-credential` command refuses while a live owner holds the private
directory. It atomically replaces the machine credential in the existing 0600 state
file. By default that write removes remembered browser sessions. `--keep-sessions`
rebinds them to the new generation. The success line says those sessions were
kept and to run `devices list` after restart. It prints no credential. Restart the
core before the new credential is used. A running server's old persistence hook
cannot write the previous binding. A failure before the write says private state did
not change. A failure once the write started says the credential may have been
replaced, because a failed directory sync cannot tell; rotate again and export again.

A live owner refreshes its lock every 10 seconds, and a lock unchanged for 30 seconds
can be reclaimed, so a core stalled that long (a paused container, for example) can
lose the directory to a rotation. Within one refresh of resuming, that core notices
and answers every bearer, cookie and audio request with 503 `ACCESS_UNAVAILABLE`: it can
no longer tell whether its in-memory credential is current. It also logs an error, closes
the WebSockets, audio streams and downloads it had admitted, answers `GET /health` with
503 and `reason` `access_authority_lost`, and exits with code 1 once it has closed. In the
image s6 starts it again. An error that does not prove a new owner, such as a failed read
of the lock, is retried and does not latch unless the lock goes unrefreshed for the full 30
seconds. See
[When a core loses its private directory](SECURITY.md#when-a-core-loses-its-private-directory).

A write such a core had already started can still land after the rotation and put the
old credential back on disk. It is not accepted: every rotation first records a hash of
the new credential in `credential-fence.json` in the private directory, and a stored
credential that does not match refuses with `ACCESS_STORAGE_CREDENTIAL_MISMATCH`. A core
does not start, `machine-token` writes no file, and `pair` and `devices` report
`ACCESS_CREDENTIAL_UNAVAILABLE`. A core already running keeps the credential it loaded,
and its next session write puts that credential back on disk. Run `rotate-credential`
again to recover, then export the token again. `--keep-sessions` is refused in this state and
changes nothing, because the stored browser sessions may be ones a rotation removed, so
every browser pairs again. A rotation that failed between the two writes, or restoring
only `access-state.json` from a backup, or rotating with a core older than this check,
gives the same refusal and the same recovery. A directory that has never rotated has no
fence and needs no migration. A fence file that is not a private regular file refuses with `ACCESS_STORAGE_UNSAFE`,
which rotation cannot repair: restore its `0600` mode or replace it, then rotate.

### Browser pairing for a web origin

A web app served on the same scheme and hostname as `access.publicOrigins.api`, on
another port, pairs and uses the API directly. Add its exact origin to
`access.allowedOrigins`; there is no other key. Request and response shapes, route
names, the cookie name, the CSRF header and the preflight bound are shared in
`@wavekit/api-types` (`access-pairing.ts`).

```yaml
access:
  mode: protected
  listenerScheme: https
  exposure: tls-termination
  allowedOrigins:
    - https://receiver.example:9443 # API
    - https://receiver.example:9446 # web app
  publicOrigins: { api: "https://receiver.example:9443", ... }
```

Another hostname or site is unsupported by design. The session cookie is host-only
and `SameSite=Strict`, so a cross-site request never carries it; `SameSite=None`
would depend on third-party cookies, which browsers block; an https page cannot
call an http API (mixed content); and the access design binds browser, API and
audio to one hostname. `localhost` and `127.0.0.1` are different sites.

Routes (JSON bodies; every access error body is `{ "code" }` only):

- `POST /api/access/pairing-codes` (machine credential only): 201
  `{ "code": "ABCDE-FGHIJ", "expiresInSeconds": 600 }`. A code lasts 10 minutes;
  at most 4 are pending (429 `PAIRING_CAPACITY`).
- `POST /api/access/pair` (allowed `Origin` required): strict body
  `{ "code", "name"?, "kind"? }`. The hyphen in the code is optional. `name` and
  `kind` follow the device label rules above and are committed with the session in
  one write. 201 `{ "deviceId", "expiresAt", "csrfToken" }` with `Set-Cookie`.
  Errors: 400 `MALFORMED_REQUEST` (an unknown key, a bad code shape, name or kind;
  the code is not consumed), 403 `ORIGIN_FORBIDDEN` / `HOST_FORBIDDEN`, 401
  `PAIRING_INVALID` (unknown, used or expired code), 429 `PAIRING_RATE_LIMITED`
  with `Retry-After: 60` (5 attempts a minute per address, 60 globally), 429
  `SESSION_CAPACITY`, 503 `ACCESS_UNAVAILABLE`.
- `GET /api/access/session`: 200 with the same DTO; 401 `AUTH_REQUIRED` without a
  valid cookie.
- `POST /api/access/session/refresh` (cookie and CSRF): 200 DTO with a new
  `expiresAt` and `Set-Cookie`.
- `POST /api/access/session/logout` (cookie and CSRF): 200 `{ "revoked": true }`;
  the cookie is cleared and the session's WebSocket and audio streams close.
- `GET`/`HEAD /api/access/devices`, `POST /api/access/devices/label`,
  `/revoke` and `/revoke-all`: as described above.

Cookie: `wavekit_session=<token>; Path=/; HttpOnly; SameSite=Strict; Max-Age=<at
most 2592000>`, plus `; Secure` when `listenerScheme` is `https`. No `Domain`, so
the cookie is host-only and shared by every port of the hostname.

CORS: only an exactly allowed `Origin` is echoed, with
`Access-Control-Allow-Credentials: true`. `Origin: null` and foreign origins get
403 `ORIGIN_FORBIDDEN` with no `Access-Control-Allow-*` header. An allowed
preflight answers 204 with methods `GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS`,
headers `Authorization, Content-Type, X-WaveKit-CSRF, X-Correlation-Id, Range` and
`Access-Control-Max-Age: 600` (below every browser's own ceiling, so at most one
preflight per origin, URL, method and header set every 10 minutes). No other
outcome carries `Access-Control-Max-Age`: a denied preflight does not, and neither
does a 503 `ACCESS_UNAVAILABLE` preflight while the API or an audio listener shuts
down. `Retry-After` is an exposed response header.

CSRF: every unsafe cookie request needs an allowed `Origin` and
`X-WaveKit-CSRF: <csrfToken>`, otherwise 403 `CSRF_REQUIRED`. Keep the token in
memory only; after a reload, `GET /api/access/session` returns it again. WebSocket
upgrades need the cookie and an allowed `Origin`.

```js
const api = "https://receiver.example:9443"
await fetch(`${api}/api/access/bootstrap`, { credentials: "include" })
let s = await (
	await fetch(`${api}/api/access/pair`, {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ code, name: "Kitchen tablet", kind: "browser" }),
	})
).json() // { deviceId, expiresAt, csrfToken }: keep in memory
const call = (path, init = {}) =>
	fetch(`${api}${path}`, {
		...init,
		credentials: "include",
		headers: { ...init.headers, "X-WaveKit-CSRF": s.csrfToken },
	})
// renew before expiresAt
s = await (await call("/api/access/session/refresh", { method: "POST" })).json()
// 401 AUTH_REQUIRED: the session is gone; ask the operator for a new code and pair again
// 403 CSRF_REQUIRED (the token was lost): GET /api/access/session reads it again
await call("/api/access/session/logout", { method: "POST" })
```

## REST Endpoints

### Health & Status

#### GET /health, /health/ready and /health/live

Three probes. A 200 always answers `{ "status": "ok", "timestamp": "<ISO 8601>" }`; a 503 says
what is wrong in its body as well as its status code.

| Route           | 200                     | 503                                                                                                                   |
| --------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `/health`       | Healthy or `degraded`   | The overall health check is `unhealthy`, or a protected core has lost its private access directory                    |
| `/health/ready` | Ready to accept traffic | Sources are configured but none is connected, or decoders are configured (and not deliberately stopped) but none runs |
| `/health/live`  | The process answers     | Never                                                                                                                 |

A 503 from `/health` answers `{ "status": "unhealthy", "reason": "<code>", "timestamp": "..." }`
with `reason` `all_decoders_down` (every configured decoder is down), `api_down`, or
`access_authority_lost` (every credential is denied, and the core is about to exit and restart:
[what it means](SECURITY.md#when-a-core-loses-its-private-directory)). A 503 from
`/health/ready` answers `{ "status": "not_ready", "reason": "<code>", "timestamp": "..." }` with
`reason` `no_source_connected`, `no_decoder_running` or `api_down`. The reasons are fixed codes,
never error messages, because `/health` is public even in protected mode.

A receiver feed paused by the operator ([pause and resume](#post-apisourcesidpause-and-post-apisourcesidresume)),
or resuming from a pause, is intentional: that source counts as neither down nor degraded (the
source component of `GET /api/status` notes it and adds `metrics.paused`), decoders waiting for it
count as neither down nor not running, and the degraded-mode monitor does not warn about it. A
failed resume (feed `error`) counts as a disconnected source again.

```bash
curl -i http://localhost:9000/health
```

For the component details behind a 503, read [`GET /api/status`](#get-apistatus).

#### GET /api

Lists every registered HTTP route, including automatic HEAD routes and routes
without schemas: `{ "openapi": "/docs/json", "enums": "/api/enums", "routes":
[{ "method": "GET", "path": "/api", "summary": "List registered routes", "tags":
["system"] }] }`. Summaries and tags come from the route schema; missing summaries
are null and missing tags are empty. The index uses the same authenticated read
admission as other API reads, and so do `/docs` and `/docs/json`: a protected core
answers 401 without a credential and accepts the machine token. The document is
OpenAPI 3.1. On a protected core it states the bearer scheme, with `security: []` on
the routes that need no credential (`/health`, `/health/live`, `/api/access/bootstrap`,
`/api/access/pair`). It has no `servers` entry: its paths are relative to the origin
that served it.

#### GET /api/enums

The accepted values of the closed lists, the same lists the routes validate against.
Static, and under the same read admission as `GET /api`.

```json
{
	"scanner": {
		"protocols": ["analog-fm", "dmr"],
		"identityKinds": ["dmr-cc"],
		"confidences": ["activity"],
		"jobModes": ["in-window", "sweep", "auto"],
		"jobKinds": ["discover", "monitor"],
		"sensitivities": ["low", "normal", "high"],
		"discoveryViews": ["full", "compact"],
		"jobViews": ["full", "compact"],
		"recorderDecisions": ["started", "refused:slots"],
		"identifyVerdictCodes": [
			"decoded",
			"heard-digital-unconfirmed",
			"undecodable",
			"nothing",
			"could-not-test"
		],
		"identifyVerdictWhy": [
			"budget",
			"unsupported-protocol",
			"unsupported-format",
			"decoders-unavailable",
			"no-live-audio",
			"window-moved",
			"source-lost",
			"cancelled",
			"interrupted",
			"artefact",
			"unknown",
			"no-samples",
			"signal-nearby"
		],
		"passiveReasons": [
			"passive-cost",
			"engine-cost",
			"measuring-baseline",
			"unknown"
		]
	},
	"activity": { "kinds": ["decoder-reception"], "categories": ["aircraft"] },
	"tuner": {
		"gainModes": ["manual", "agc"],
		"directSamplingModes": ["off", "i", "q"],
		"controlModes": ["internal", "external"],
		"changeActors": ["web", "agent", "scanner-job"],
		"changeReasons": ["rest-command", "scanner-hop"],
		"changeFields": ["frequency", "sampleRate"]
	},
	"sources": {
		"verdictCodes": ["ok", "no-samples", "receiver-no-device"],
		"deviceFacts": [
			"present",
			"absent",
			"malformed",
			"probe-failed",
			"stale",
			"unreachable",
			"none"
		]
	},
	"decoders": {
		"verdictCodes": ["decoding", "listening"],
		"receptionHints": ["nothing-heard", "heard-undecoded"],
		"inputStates": ["flowing", "none", "unknown"]
	},
	"recordings": { "kinds": ["dsd-fme-call"] }
}
```

Some lists are shortened here; the answer holds every value.

#### GET /api/diagnostics

Why the core is slow, in one read, under the same access admission as every other route. One
sample serves all callers for 2 s, so polling cannot multiply its cost.

```json
{
	"at": "2026-11-07T10:00:02.000Z",
	"eventLoopUtilization": 0.31,
	"eventLoopDelay": {
		"last": { "maxMs": 14.2, "p99Ms": 11.3 },
		"maxMs10m": 96.1,
		"p99MaxMs10m": 24.5,
		"intervals10m": 300
	},
	"process": {
		"windowMs": 2001,
		"cpuCores": 0.42,
		"userSeconds": 812.4,
		"systemSeconds": 120.8
	},
	"containerCpuCores": 1.35,
	"threads": {
		"rows": [
			{ "tid": 41, "name": "node", "cpuSeconds": 620.1, "cpuCores": 0.2 }
		],
		"truncated": false
	},
	"threadsTimedOut": false,
	"channels": {
		"rows": [
			{
				"id": "ch-1",
				"sourceId": "rtl-1",
				"decoderId": "multimon",
				"generation": 3,
				"centerHz": 100000000,
				"bandwidthHz": 12500,
				"outputRateHz": 48000,
				"format": "cu8",
				"filterTaps": 973,
				"inputSampleRateHz": 2400000,
				"stats": {
					"outputSamples": 480000,
					"droppedSamples": 0,
					"saturatedSamples": 0,
					"queueHighWaterBytes": 8192
				}
			}
		],
		"truncated": false
	}
}
```

| Field                  | Meaning                                                                                                                                                                                       |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eventLoopUtilization` | Share of the time the main thread was busy over `process.windowMs`, 0 to 1. Null on the first sample                                                                                          |
| `eventLoopDelay`       | The core's loop meter: the last 2 s interval and the worst over 10 minutes, in ms. The meter runs anyway (10 ms resolution, a fixed histogram); this route adds no timer. Null when not wired |
| `process`              | All threads of the core together: cores averaged since the previous sample (at least 2 s), and totals since it started. `windowMs` and `cpuCores` are null on the first sample                |
| `containerCpuCores`    | The whole container with its decoder processes, in cores. Natively on cgroup v2: the core's own service or session, null in the host's root cgroup; a v1 host outside one: the whole machine  |
| `threads`              | Linux only, null elsewhere: each thread's name, CPU seconds since it started, and cores over the window (null when the previous sample did not read that thread), busiest first               |
| `threadsTimedOut`      | True when the thread reads did not finish in time: `threads` is then partial with `truncated`, or null                                                                                        |
| `channels`             | Open channelizer outputs with what they cost: filter length, input and output rate, and the process's last counters (`stats`, every 5 s, null before the first). Null without a channelizer   |

A part that fails to read answers null, and the sample still serves its 2 s.

A thread's `name` comes from a closed set, because any program can set a thread's kernel name to
anything. It is one of `node`, `libuv-worker`, `V8Worker`, `DelayedTaskSche`, `SignalInspector`,
`InspectorIo`, `WorkerThread`, `activity-writer`, `scanner-snapsho` or `aircraft-db-imp`,
`spectrum-worker` for a spectrum worker of any source, and `other` for everything else.

The core does not measure each decoder process. `containerCpuCores` minus `process.cpuCores` is
what they use together, roughly: the two windows differ.

A sample reads `/proc` with at most 1 directory read and 64 file reads, one at a time and never
through a shell or a child process, and answers within 250 ms of starting them whatever they do;
`truncated` says when a list was cut (64 threads, 64 channels). That is at most 32.5 reads a second
however many clients poll. A read that hangs is left behind and holds one file-pool thread; until
it settles, no new walk starts and each sample answers `threads: null` with `threadsTimedOut: true`.
The answer stays under about 40 KB with ordinary ids (64 × 125 B of threads, 64 × 450 B of channels).

#### GET /api/agent/status

One compact answer, always under 4 KiB, to "what is the receiver doing", for agents
and scripts. It uses the same read admission as the other API reads and never
includes free-text errors; each field summarizes a fuller route.

This is the route to poll. It reads no discovery, journal or SQLite data, and builds no job plan
or scanner status: one read each of the decoder, source, tuner, live-audio and in-memory Activity
counters, one small row per scanner job, and the store's record count. Its work follows the number
of decoders and jobs, not the number of discoveries.

The size is a hard bound. Lists keep their first rows: two sources and two tuners,
nine decoder rows and nine `lastDecode` rows. Nine is the number of built-in decoder
types, but rows are decoder instances, so two instances of one type take two rows.
Decoders with a problem verdict (anything but `decoding`, `listening` or `off`) come
first, so the cut drops healthy decoders before a failed or suspended one;
`hiddenProblems` counts the problem decoders still cut. Ids are cut to 32 bytes of
JSON, decoder protocols to 16, job names to 32 and reasons to 24, and
`scanner.discoveries` stops at 1,000,000, the most `storage.maxDiscoveries` accepts.
`truncated` is `true` when a list or an id was cut or that count stopped; read the
fuller route then.

| Field            | Summary of                   | Content                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `at`             |                              | ISO time of the answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `truncated`      |                              | `true` when a list was cut at its cap, an id was shortened or `scanner.discoveries` stopped at its cap (a shortened job name alone does not set it)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `tuners`         | `GET /api/tuner`             | `sourceId`, `frequencyHz`, `sampleRateHz`, `gainMode`, `gain` (tenths of a dB; null in AGC), `owner` (`wavekit`, `external` while an external client such as SDR++ controls it, `scanner` while a scanner job holds the tuner lease), `declaredOnly` (frequency or rate only from config). Unknown values are null                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `sources`        | `GET /api/sources`           | `id`, `connected`, `state` (the source activity state), `sampleAgeMs`, `warnings` (`rate-mismatch`, `signal-flat`), `feed` (the receiver feed state: `live`, `paused`, `resuming`, `error`), `tuningUnverified` (`true` while the tuner's frequency, sample rate, gain or gain mode is unknown, for example after a plain resume), `verdict` (the [`verdict.code`](#get-apisources) of `GET /api/sources`, absent when it reads `ok`), `passive` (why the cost guard holds passive scanning off: a [`reasonCode`](#get-apiscanner) of `GET /api/scanner`, absent otherwise), `tuning` (why the centre or rate is not proven: the [`tuningUnproven.cause`](#get-apisources) code of `GET /api/sources`, `doubt` for any doubt, `engine` for any engine cause; only on a row without `verdict`, absent while proven), `receiver` (`strength`, `learnedState`, `tuningRestored`: the [receiver fields](#receiver-and-candidate-fields) of `GET /api/sources`, absent before the receiver is identified) |
| `liveAudio`      | `GET /api/live-audio/status` | `running`, `health`, `sourceId`, `modulation`, `offsetHz`, `clients`, `squelchOpen` (null while stopped); null without live audio                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `scanner`        | `GET /api/scanner`           | `enabled`, `activeJobs` (not yet ended), `heldJobs` (sweeps paused with reason `resumed-without-retune`), both counts null if saved jobs are unreadable, `discoveries` (records in the discovery store; null if this core cannot say), `job` (the most recently updated held sweep, else the most recently updated active job: `id`, `name`, `kind`, `state`, `reason`, `sourceId`) or null; null without the scanner                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `decoders`       | `GET /api/decoders/summary`  | one row per decoder instance, problem verdicts first, then configuration order: `id`, `protocol` (the decoder type) and the same `verdict` `code` and `actions` (at most three, most helpful first), with `cause` (`host` or `decoder`, whose loss stopped it) only on a loss verdict (`efficiency-drops`, `efficiency-late-drops`, `efficiency-cpu`, at most two actions) and never `retryAt` (read the summary route for it); the verdict sentence is on the summary route. A `listening` row may add the summary's `reception` (`heard-undecoded` or `nothing-heard`)                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `hiddenProblems` | `GET /api/decoders/summary`  | number of decoders with a problem verdict cut from `decoders` by its cap (0 when every problem shows)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `activity`       | `GET /api/activity/status`   | `state` (`disabled`, `opening`, `retrying`, `available`, `unavailable`) and `rows` (null unless available)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `lastDecode`     | `GET /api/decoders/summary`  | `{ protocol, at }` per protocol with output (over every decoder), newest first                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

A scanner job owns a tuner only while it holds the tuner lease: passive jobs never
take one, and a sweep the operator paused keeps it until it is released.

The DTO and its Zod schema are `AgentStatus` and `agentStatusSchema` in `@wavekit/api-types`.

```bash
curl --header "@$HOME/.config/wavekit/machine-token.header" \
  https://wavekit.example:9443/api/agent/status
```

#### GET /api/status

Full system status including sources, decoders, audio output, and tuner relay (if enabled).
`version` is the root `package.json` version. It is put into the bundle at build time
(`build-file.mjs`; vitest defines the same value), so a built image, `pnpm run dev` and
tests all report the same version. The same value names the version in the config export
header and in the band-plan URL fetcher's `User-Agent`.

```bash
curl http://localhost:9000/api/status
```

**Response**:

```json
{
	"uptime": 3600,
	"version": "1.0.0",
	"sources": [
		{
			"id": "rtl-pi",
			"type": "rtl_tcp",
			"connected": true,
			"bytesReceived": 847000000,
			"dataRate": 4096000,
			"reconnectAttempts": 0
		}
	],
	"decoders": [
		{
			"id": "dsd-main",
			"type": "dsd-fme",
			"running": true,
			"health": "running",
			"pid": 1234,
			"uptime": 3590,
			"stats": {
				"bytesIn": 423000000,
				"eventsOut": 847,
				"errors": 2
			}
		}
	],
	"audio": {
		"outputPort": 8080,
		"clientsConnected": 1,
		"format": "S16LE",
		"sampleRate": 48000
	},
	"tunerRelay": {
		"enabled": true,
		"listening": true,
		"host": "0.0.0.0",
		"port": 1234,
		"sourceId": "rtl-pi",
		"clientsConnected": 1,
		"controlPolicy": "exclusive",
		"bytesSent": 421000000,
		"bytesReceived": 120,
		"lastFrequency": 446524920,
		"lastSampleRate": 2048000,
		"lastCommand": "set-frequency",
		"lastCommandAt": "2024-05-21T03:12:01.123Z",
		"lastCommandValue": 446524920,
		"commandHistoryLimit": 200,
		"commandStats": [
			{
				"id": 1,
				"name": "set-frequency",
				"count": 6,
				"lastValue": 446524920,
				"lastSeenAt": "2024-05-21T03:12:01.123Z"
			}
		],
		"commandHistory": [
			{
				"id": 1,
				"name": "set-frequency",
				"value": 446524920,
				"at": "2024-05-21T03:12:01.123Z",
				"clientId": "client-1",
				"clientRemote": "192.0.2.50:50522"
			}
		]
	}
}
```

The 2026-11-16 core adds `reasons` and `load` (older cores omit both):

```json
{
	"status": "degraded",
	"reasons": [
		{
			"code": "sweep-suspends-decoders",
			"level": "info",
			"message": "A scanner sweep suspends 2 decoder(s) on 1 source(s); they resume when it ends and are not counted down",
			"fix": "GET /api/scanner/jobs?view=compact names the sweep; POST /api/scanner/jobs/:id/cancel ends the hold (a paused sweep keeps it)",
			"sources": [{ "sourceId": "rtl", "decoders": 2 }]
		},
		{
			"code": "recorder-refusal-streak",
			"level": "warn",
			"message": "The analog recorder has kept nothing for 7 min, refusing every candidate (newest refused:tuning); GET /api/scanner/recorder/decisions lists them",
			"fix": "GET /api/sources (sources[].tuningUnproven), then POST /api/tuner/:sourceId/take-back",
			"streak": {
				"since": "2026-01-01T10:00:00.000Z",
				"durationMs": 420000,
				"newestCode": "refused:tuning",
				"newestAt": "2026-01-01T10:06:50.000Z",
				"refusals": 31,
				"raisesStatus": true,
				"pending": false,
				"fix": "GET /api/sources (sources[].tuningUnproven), then POST /api/tuner/:sourceId/take-back"
			}
		}
	],
	"load": {
		"at": "2026-01-01T10:07:00.000Z",
		"processCpuCores": 0.82,
		"containerCpuCores": 1.1,
		"eventLoopUtilization": 0.31,
		"eventLoopDelayMaxMs": 14,
		"eventLoopDelayP99Ms": 12,
		"eventLoopDelayMaxMs10m": 48,
		"details": "/api/diagnostics"
	}
}
```

`status` is the verdict to read: `health.status` (the components' own verdict) raised to
`degraded` by a `warn` reason; `unhealthy` is never lowered. `reasons` (empty when nothing
applies) says why, each with a closed `code`, fixed `message` text and the `fix` call:

- `sweep-suspends-decoders` (`info`): a scanner sweep holds a source, so its configured decoders
  are suspended (`suspension.reasonCode: "tuner-scanning"`). They are not counted down, so a sweep
  never makes the core `unhealthy` (nor `/health` 503 or `/health/ready` not ready); a decoder that
  faulted still counts. `sources` lists the held sources and how many decoders each suspends.
- `sweep-hold-without-job` (`warn`): decoders are suspended `tuner-scanning` on a source that no
  live scanner job (starting, running, holding or paused) names and no job ended on in the last
  30 seconds, so the hold outlived its job. `sources` lists them, and the core reads `degraded`.
  A job takes its ended state first and then stops its probes, puts the tuner back (waiting up to
  1 second for the source to show the restored tuning) and only then releases the decoders, which
  can take a few seconds; a job that ended within 30 seconds still accounts for the hold, which
  reads as `sweep-suspends-decoders` meanwhile. The 30 seconds run from the job's `updatedAt`,
  which a later write after its end can bump: that only extends them. A job deleted during that
  teardown (about a second) has no row left, so its hold can briefly read as
  `sweep-hold-without-job` until the decoders are released.
- `recorder-refusal-streak` (`warn`): the wideband analog recorder has kept no file and started
  no recording that went on (a recording that started and then failed with one of the codes
  below does not count as started) for over 5 minutes while refusing candidates with a code an
  operator can fix
  (`refused:tuning`, `refused:cpu`, `refused:slots`, `refused:no-iq`, `refused:store`,
  `refused:start-failed`, `discarded:store-backlog`, `discarded:write-failed`,
  `discarded:buffer-full`), no two of them in a row more than 5 minutes apart and the newest at
  most 5 minutes old. `refused:store` is the store's refusal of the recording (its receipt error
  says why); for `storage-cap` (the recordings quota) the admission has already removed what it
  could (up to 8 removable finished analog recordings), so the quota holds only protected
  recordings, a removal failed, more was needed than 8 recordings free at once, or recordings in
  flight took the room it freed.
  `refused:tuning` counts only while its source's tuning is unproven
  (`tuningUnproven` on [`GET /api/sources`](#get-apisources)): the recorder also refuses a
  snapshot from before a retune with it. `refused:slots` counts only while no recording runs on
  its source (no `recorder.sessions` entry with that `sourceId` on `GET /api/scanner`): with one
  running, every slot is busy recording, which is no fault. Classification outcomes (`refused:not-analog`,
  `discarded:unvoiced`, ...) and `refused:record-disabled` (recording turned off on the job, an
  operator's choice) never make a streak. `fix` is the call for the newest code; `streak` is the
  same object as on [`GET /api/scanner/recorder/decisions`](#get-apiscannerrecorderdecisions).
  Exactly 5 minutes does not raise it; any longer does. A recording's outcome is its terminal
  decision (`finalized`, `refused:*`, `discarded:*`), never a step such as `classed` or `voiced`.
  While a recording that started has no outcome yet (still recording, or done and waiting for its
  store receipt), `streak.pending` is true: it neither breaks the streak nor ends it, and it holds
  back only a raise the streak would first earn while it runs (it started within 5 minutes of the
  streak's start, or before it), never one already earned before it started. If that recording
  then fails with one of the codes, the streak goes on from its first refusal; any other end
  breaks it, including one whose start already rolled out of `recent`.

`load` holds the CPU and event-loop figures of the shared
[`GET /api/diagnostics`](#get-apidiagnostics) sample: status reuses the newest sample when it
is under 2 s old and otherwise takes one, the same sample `/api/diagnostics` then answers with,
so the core samples at most once every 2 s whoever asks: `processCpuCores` (all threads, 1 is one core),
`containerCpuCores`, `eventLoopUtilization` (0 to 1), `eventLoopDelayMaxMs` and
`eventLoopDelayP99Ms` (the last 2 s) and `eventLoopDelayMaxMs10m`. A figure reads null until the
sample has one (the first has no CPU window); `load` is null when the sample failed. When no
sample is under 2 s old, the answer waits for a new one, which reads the per-thread CPU within a
250 ms budget (`threadReadBudgetMs`), so `/api/status` can take up to about that long.

#### GET /api/resources, /api/resources/container and /api/resources/backpressure

`GET /api/resources` is one snapshot of the core's resource use: container CPU and memory,
one status per SDR host, and per-source backpressure. `/api/resources/container` and
`/api/resources/backpressure` return just one of those parts. The `resources` WebSocket
channel pushes the same data as it changes.

The snapshot (and `resources:snapshot`) also carries optional `linkAdvisories`, one entry
per network source with a link advisory, including `level: "none"` after a recovery, so a
client can tell when a link condition clears. Each entry has `sourceId`, `level` (`none`,
`unproven`, `dropping`), `lossReason` (as `LinkAdvisory.lossReason`, always present on
`dropping`), `since` (ISO time the current `level` and `lossReason` began) and
`episodeSince` (ISO time of the first `dropping` of the episode; kept while dropping and
until the advisory has been non-dropping for 60 s, then removed, so a later `dropping`
starts a new episode). The states are computed once per broadcast tick, before the
snapshot is sent; `GET /api/resources` returns the last tick's states. Older cores omit
the field. Outside a container on cgroup v2, the "container"
figures describe the core's own cgroup, meaning its service or login session; they are
unavailable if the core sits in the host's root cgroup.

#### GET /api/telemetry/fanout

Fanout telemetry: global drop counters, how many branches are under backpressure, and
per-branch detail. `GET /api/telemetry/fanout/branches` lists the branches and
`/api/telemetry/fanout/branches/:branchId` reads one. The `fanout` WebSocket channel pushes
snapshots.

#### GET /api/resources/sdr-hosts

`SdrHostStatus[]`, one per configured SDR host (also `sdrHosts` in
`GET /api/resources` and one host at `/api/resources/sdr-hosts/:sourceId`). The 2026-10-16 core
adds optional `version`: the version the SDR host reports in its own
`GET /api/status` (the `@wavekit/sdr-host` package version), kept only when it is
1–64 printable ASCII characters, otherwise null; null while the host is
unavailable, and absent on older cores. A host body that is not a JSON object
counts as a fetch failure (`available: false`, `fetchError` set).

#### GET /api/resources/link-quality

Returns `SourceLinkQuality[]` for IQ sources with a link-burst handle. Each report has
`sourceId`, `transport` (`loopback` or `network`), ISO `at`, `absorber`, `arrivals`,
`attribution`, `upstreamDropBytesPerSecond` and nullable `receiver`.

- `SourceLinkAbsorber`: `enabled`, `capacityBytes`, `capacitySeconds`, `heldBytes`,
  `peakHeldBytes10m`, `peakHeldMs10m`, nullable `laggardExcludeMsMax10m`,
  `absorbedBytesTotal`, `overflowBytesTotal`, `overflowChunksTotal`, `flushedBytesTotal`,
  `absorbedBytes10m`, `overflowBytes10m`, `flushedBytes10m`. Disabled absorbers report
  `enabled: false` and zeros, with `laggardExcludeMsMax10m: null`.
- `SourceLinkArrivals`: `windowMs`, nullable `worstStallMs` and `gapP99Ms`,
  `burstSeconds`, `catchupBytes10m`, `chunks10m`. The reporting window is 600,000 ms.
- `attribution`: nullable `last` and `counts10m` keyed by `DropAttribution`
  (`none`, `link`, `host`, `consumer`, `unknown`).
- `SourceLinkReceiver`: nullable `interfaceKind` (`ethernet`, `wireless`, `other`),
  `signalDbm`, `undervoltageNow`, `throttled`; no host names or addresses.
- Optional `histograms` (`SourceLinkHistograms`): `windowMs`, `gapBucketUpperMs`,
  `gapCounts` (48 buckets), `chunkSizeBucketUpperBytes`, `chunkSizeCounts` (16 buckets),
  `catchupBucketUpperBytes`, `catchupCounts` (16 buckets). Counts align with upper edges;
  catch-up counts are per closed burst. Omitted if unavailable.
- Optional nullable `loopDelay` (`SourceLinkLoopDelay`): nullable `last` containing
  `maxMs` and `p99Ms`, nullable `maxMs10m` and `p99MaxMs10m`, and `intervals10m`.
  This is process-wide event-loop delay; reporting does not reset the meter.

#### GET /api/resources/link-quality/:sourceId

Returns one `SourceLinkQuality`, or HTTP 404 with
`{ error: "NotFound", code: "LINK_QUALITY_NOT_FOUND", message: "No link-quality report for this source" }`.
The `resources` WebSocket channel emits `resources:link-quality` with the report array
on the resource broadcast tick when link-quality reporting is present.

Link-burst additions are optional and additive; older cores omit them:

- `LinkAdvisory.burst` (`LinkBurstSummary`): nullable `worstStallMs`,
  `overflowedBytes10m`, `burstSeconds`.
- `LinkAdvisory.lossReason`: why samples were lost; absent when nothing was lost.
  `level: "dropping"` (fewer bytes read than the rate needs: a received-rate
  shortfall or receiver-side drops) always carries one of three causes, decided
  afresh at every check over the window W the loss can lie in: the received rate is
  a 10 s average ending at the last 5 s metrics report, so W reaches back to the
  report that bounds that average, 10 to 15 s (at most 15 s); a `dropping` from
  receiver-side drops alone, with no average, uses the last 10 s. The core's load
  comes from one signal, the core main-thread load reading (event-loop utilisation
  per 2 s take and worst event-loop delay); any load governor reads the same signal.
  Over W the advisor reads the busiest single take (plus the take just before W, so
  a take that straddles the end of a busy spell, and reads diluted, does not hide
  it), the worst event-loop delay (including the interval in progress) and the
  source's longest arrival gap:
  1. `core-busy` when a take was at least 0.90 busy or the worst event-loop delay
     was at least 200 ms (at 2.4 MS/s that stall is 960 kB, more than a typical
     socket buffer holds). It means the link was not assessed: the core's own load
     explains the loss, and it takes precedence over an arrival gap on purpose, since
     under stress a gap is not trustworthy evidence about the link;
  2. `source` when an arrival gap exceeded the worst event-loop delay by at least
     200 ms (a gap the core's own stalls cannot explain);
  3. `source` when every take over W was read and under 0.70 busy, the take in
     progress (once at least 0.5 s long) is under 0.70 too, and the loop delay
     stayed under 50 ms (which cannot lose bytes);
  4. otherwise `unknown`: a take between 0.70 and 0.90, a loop delay between 50 and
     200 ms, or missing evidence (for example when the core stopped sampling its
     event loop for over 6 s).

  Because W spans the whole average, loss the core caused leaves the average no
  later than the busy takes that caused it leave W: the end of a busy spell never
  reads `source`, and a link that keeps falling short after the core recovered reads
  `source` once W holds only healthy takes (within about 20 s). Evidence right at a
  threshold may switch the cause between `source` and `unknown` from one check to the
  next. A source that is disconnected, or whose feed is paused or resuming, is not
  classified: it reads `level: "none"` with no `lossReason`, and its 10 s window
  starts afresh once it is live again. While the tuner is under external control,
  `source` reads `unknown`, and when the core takes the tuner back the received
  average starts afresh, so a shortfall from that time never reads `source`. Only
  `source` is the receiver link's fault, so only it is helped by a lower sample rate.
  `branch-congestion` (never on `dropping`) means every byte arrived and an internal
  fanout branch dropped them after an arrival gap.

- `ResourceAlert.lossReason` (`resources:alert` of type `link-capacity` only): the
  advisory's `lossReason`, with the same values; absent when the advisory has none.
  An alert is sent once per change of `level` or `lossReason`, so a cause change
  re-reports; a recovery to `none` sends no alert (it shows in the snapshot's
  `linkAdvisories`). Clients treat only `source` as loss on the receiver link. The web
  app reads the cause from the snapshot's `linkAdvisories` only: a core that sends no
  `linkAdvisories` gives no link notice and no Receiver marker, so it claims nothing
  rather than guessing from `severity`.
- `DecoderEfficiencySourceView.attribution` (`DropAttribution`) and `lateDrops`
  (`DecoderLateDropsView`): `condemningWindows`, `windows`, nullable ISO
  `cooldownUntil`, `sheddable`, and `held` (`nothing-sheddable`, `link-or-unknown`, or
  null). `DecoderEfficiencyDetail` gains `late-drops` for sustained late-drop shedding.
- `ReceiverCapabilities.iqDelivery` (`ReceiverIqDelivery`): nullable `advertised`
  array of `raw` / `channels`, `configured` (`raw`, `channels`, `auto`) and
  `resolved` (`raw`). Configuration defaults to `auto`; `channels` is reserved and
  rejected until channel delivery is implemented.
- `SdrHostStatus.iqDelivery`: nullable object with `modes` (`raw` / `channels` array),
  preserved on resource responses when the SDR host advertises it.

### Sources

#### GET /api/sources

List all configured sources.

```bash
curl http://localhost:9000/api/sources
```

`verdict` says what the state means, in one closed code (listed in `GET /api/enums`): `{ code, message, deviceFacts }`. The message is fixed text, never a value from the receiver.

| `code`                 | Meaning                                                                                                                                                                                                                                          |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ok`                   | Samples are flowing                                                                                                                                                                                                                              |
| `waiting`              | Connected, the first samples are not due yet                                                                                                                                                                                                     |
| `no-samples`           | Connected with no IQ; the receiver's status API says nothing that explains it                                                                                                                                                                    |
| `receiver-no-device`   | The receiver reports no device: re-attach USB. Needs `deviceFacts: "absent"`, and rtl_tcp not reported running. A failed USB check is not this code; only a receiver too old to report its check can still read this way, and its message hedges |
| `receiver-not-running` | The receiver's rtl_tcp does not run. Needs `deviceFacts: "present"`, or `probe-failed`, whose message says the device state is unknown                                                                                                           |
| `backpressure`         | The core is not keeping up with this source                                                                                                                                                                                                      |
| `disconnected`         | Not connected to the receiver                                                                                                                                                                                                                    |
| `feed-paused`          | An operator holds the receiver feed off (`feed.state` `paused` or `resuming`)                                                                                                                                                                    |
| `feed-error`           | Resuming the feed failed (`feed.state` `error`)                                                                                                                                                                                                  |
| `ended`                | A recording source reached its end                                                                                                                                                                                                               |

`deviceFacts` says what the receiver's status API can tell, and only `present` and `absent` assert a device state: `present` or `absent` (a fresh answer stating a boolean), `malformed` (it answered without one), `probe-failed` (it answered, but its USB check failed or timed out), `stale` (its last answer is over 15 s old), `unreachable` (it does not answer now), `none` (this core polls no status API for the source). Samples flowing outrank any report, so a receiver that says "no device" while IQ arrives still reads `ok`. The verdict is on this route and on `source:status` events (where a change that comes only from the receiver's facts waits for the 10 s heartbeat) and, as a bare code, on `GET /api/agent/status`.

`tuningUnproven` says why the source's centre or sample rate is not proven by the core's tuning ledger and what to do, one reason per source: `{ code: "tuning-unproven", cause, fields, message, fix, since, refusals }`. It is absent while both are proven or settling, and on sources the ledger never saw (recordings, audio sources). While it stands, the scanner's recordings and identification of the source's signals wait: `refusals.recording` counts the track snapshots the analog recorder refused (`refused:tuning`) and `refusals.identification` the snapshots classified on the unproven tuning (spectral evidence only, so their discoveries stay candidates), both since `since`, when this cause began (a new cause starts again from 0). `fields` lists the unproven fields (`frequency`, `sampleRate`). `message` and `fix` are fixed text per cause, never a value from the receiver or a client.

| `cause`              | Meaning                                                                                                                                                                                                                                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plain-resume`       | A resume without restore holds the tuning: the core writes nothing until the tuning is taken back ([`POST /api/tuner/:sourceId/take-back`](#post-apitunersourceidtake-back)), set (`POST /api/tuner/:sourceId/tune`) or restored; `resumeOutcome` on `GET /api/tuner/:sourceId` says why it was left as found |
| `relay-attached`     | A relay client is attached and sent no tuning on this connection; the core does not write over it                                                                                                                                                                                                             |
| `external-control`   | The tuner is under external control                                                                                                                                                                                                                                                                           |
| `scanner-lease`      | A scanner job holds the tuner and its hop has not settled                                                                                                                                                                                                                                                     |
| `lost-ownership`     | Another core owns the receiver                                                                                                                                                                                                                                                                                |
| `declared-write-off` | `tuner.writeDeclaredTuningOnConnect` is false and nothing was set since the connection began                                                                                                                                                                                                                  |
| `reset-policy`       | `tuner.reconnectPolicy` is `reset` and nothing was set on this connection                                                                                                                                                                                                                                     |
| `doubt:<reason>`     | Evidence that the receiver moved without a frame (`untracked-retune`, `host-centre-mismatch`, `rate-truth-mismatch`, `pipeline-error`, ...); the core writes the held tuning again                                                                                                                            |
| `no-session`         | The receiver is not connected                                                                                                                                                                                                                                                                                 |
| `no-receipt`         | No tuning frame reached the receiver on this connection yet                                                                                                                                                                                                                                                   |
| `engine:<reason>`    | Both are proven, but the spectrum engine cannot place its newest samples after the proof (`upstream-loss`, `no-anchor`, `before-session`, ...: the reasons of `trustShadow.unverifiedBlocks` on [`GET /api/spectrum`](#get-apispectrum)); usually gone within a second                                        |

No connection comes first (`no-session`, whatever the core would write on one), then a cause the core writes nothing for (a plain resume over a doubt). A cause that changes with no ledger event (a relay client attaching, a scanner lease, the engine's label) is read again at the next refusal, at most every 250 ms, so refusals count under the cause standing when they happen. `GET /api/agent/status` carries the cause's code as `tuning` (a doubt without its reason) on a source row whose `verdict` reads `ok`.

**Response**:

```json
[
	{
		"id": "rtl-pi",
		"type": "rtl_tcp",
		"host": "<pi-address>",
		"port": 5555,
		"connected": true,
		"activity": {
			"state": "streaming",
			"lastSampleAt": "2026-10-08T12:00:00.000Z",
			"sampleAgeMs": 12,
			"timeoutMs": 10000
		},
		"bytesReceived": 847000000,
		"dataRate": 4096000,
		"caps": {
			"kind": "iq",
			"sampleRate": 2048000,
			"format": "U8_IQ",
			"exclusive": false
		}
	}
]
```

**Rate truth (network sources).** Every 5 s metrics interval compares the bytes
actually received with `caps.sampleRate` × bytes per sample (2 for `U8_IQ`, 4 for
`S16_IQ`, 2/4 × channels for `S16LE`/`FLOAT32LE`; `auto` is not checked). When
every trusted interval for at least 30 s deviates by more than 2 % in the same
direction (an interval with no bytes at all is a `waiting`/`stale` source, not a
rate, and is not trusted), the source gains
`rateMismatch: { declaredSampleRateHz, measuredSampleRateHz, deviation, since }`
(also on `source:status` and in `/api/status`) and core logs a warning; it
disappears after 30 s of agreement, on a caps rate/format change and on
disconnect. Caps are never corrected from it. A positive `deviation` means the
dongle runs faster than declared (an external tuner client changed its rate);
a negative one can also be loss upstream. Intervals that cannot be trusted are
skipped: the first after a (re)connect and any in which local backpressure
paused the socket. Recordings are not checked.

**Signal flat (IQ network sources).** The sibling of rate truth: the right rate
at a dead level (e.g. an external SDR++ client left the dongle at near-zero
gain) also decodes nothing. For `kind: "iq"` sources in `U8_IQ` (zero 127.5,
full scale 127.5) or `S16_IQ` (zero 0, full scale 32768), core reads one IQ
component every 1021 of the stream (about 4000 reads/s at 2 Msps) and computes
each 5 s interval's level as the RMS of the components about zero, in dBFS
(`20·log10(rms / fullScale)`, floored at −150). While measured, the source
carries `signalLevelDbfs` (latest interval, 0.1 dB). When every measured
interval for at least `health.signalFlatHoldMs` (default 30 s) is below
`health.signalFlatThresholdDbfs` (default −40 dBFS, about 1.3 LSB RMS in u8;
the incident measured about −46.5, a normal antenna noise floor sits at −33 or
higher), the source gains `signalFlat: { levelDbfs, thresholdDbfs, since }`
(also on `source:status` and in `/api/status`; `levelDbfs` is the latest
interval) and core logs a warning. It clears (info log) after the same hold at
threshold + 3 dB or more, so a level hovering at the threshold does not flap,
and on a caps rate/format/kind change, (re)connect and disconnect. An interval
with no bytes (`waiting`/`stale`) breaks a run and never raises it. Audio PCM,
`auto` formats and recordings are not measured (no `signalLevelDbfs`).

**Receiver endpoint (rtl_tcp sources with an SDR host).** With
`sdrHost.endpointSelection: auto` on the source (omitted or `off` by default; it
needs the resource monitor and the SDR host poller), core reads the receiver's own
address list from the configured SDR host's `/api/status` (`receiverId`,
`endpoints`). It moves the IQ connection to a better listed address, for example
the Pi's Ethernet address when the source dials its Wi-Fi address, once that
address answers with the same `receiverId` and an `RTL0` header. It falls back to
the configured host after three failures there within 10 minutes (failed connects or
ended sessions), or when the receiver stops listing the address or restarts as a
different process. Only literal unicast IPs from the configured receiver's list are
ever dialed, never loopback, link-local, mapped or mDNS answers, and its API is probed
only on the configured API port. Upgrades are at least
5 minutes apart. Only sources present at startup are covered. Such a source carries `endpoint: { configuredHost,
activeHost, reason, at }` (also on `source:status` and in `/api/status`); `url`
stays the configured address. Other sources never carry `endpoint`. See
[receiver-endpoints](specs/receiver-endpoints/design.md).

**Connect failures.** While a network source is not connected after a failed attempt,
its entry carries `connectFailure`: `target` (the attempt's `host:port`, omitted when the host
is not a plain name or address), `errorClass` (`refused`, `timeout`, `unreachable`,
`not-found`, `reset`, `closed`, `stalled`, `silent` or `other`), `attempts` (failed attempts since a connection
last delivered data), `lastAttemptAt` (ISO time) and a short fixed `hint`, for example:

```json
"connectFailure": {
	"target": "receiver.local:1234",
	"errorClass": "refused",
	"attempts": 3,
	"lastAttemptAt": "2026-01-01T00:00:00.000Z",
	"hint": "Nothing listening at receiver.local:1234: is the bridge or rtl_tcp running?"
}
```

The class comes from the socket error code (`ECONNREFUSED` is `refused`, `ETIMEDOUT` or the
core's connect timeout `timeout`, `EHOSTUNREACH`/`ENETUNREACH`/`EHOSTDOWN` `unreachable`,
`ENOTFOUND`/`EAI_AGAIN` `not-found`, `ECONNRESET`/`EPIPE` `reset`, a close by the peer
without an error `closed`, the stall watchdog `stalled`, a source with candidates whose endpoint
sent no data payload within 10 s of the connect `silent`, anything else `other`); the hint is fixed text per class and never repeats the
error message. The field goes once a connection delivers its first data (the rtl_tcp header),
not when the TCP connection is accepted: a receiver that accepts and then resets before
sending anything keeps counting attempts; any first data clears the record, so a stall or
reset after data starts again at 1. Pausing the feed clears it too (a deliberate close is no
failure). A peer close after a healthy session (payload seen) is a disconnect and starts no
record. While connected the field is not shown.

#### Receiver and candidate fields

**`candidate`** (only `rtl_tcp` `U8_IQ` sources with `candidates` in the config): the endpoint in
use. `index` (0 is the configured `host`/`port`, 1 onwards the candidates in config order),
`count` (all endpoints), `label` (the candidate's label, if any), `target` (`host:port`, null when
the host is not a plain name or address), `selectedBecause`, `delivering` (it sent a data
payload since it was selected; a header alone does not count, and an endpoint that sends bytes
without a valid `RTL0` header delivers with an unknown receiver), `failures` (losses since then)
and `retries` (losses after which a delivering endpoint is left, 3). `selectedBecause` reads
`configured` before any attempt, `first reachable`, `previous failed: <class>` once it delivered
after a switch (the class is a `connectFailure.errorClass` or `lost`, with `(N losses)` when the
endpoint left had delivered), or `trying: previous failed: <class>` while it is being tried.
An endpoint that accepts the connection but sends no data payload (a header alone does not
count) within 10 s of the connect (twice the 5 s connect timeout) fails as `silent` and the next
endpoint is tried.

**`receiver`** (tracked `rtl_tcp` `U8_IQ` sources, once their first connection identified the
receiver): which receiver the source reaches and whose learned state applies.

```json
"receiver": {
	"key": "unit:0123456789abcdef0123456789abcdef",
	"strength": "unit",
	"tunerType": 5,
	"serial": "SDR04711",
	"candidateLabel": "usb",
	"selectedBecause": "previous failed: refused",
	"learnedStateNamespace": "engine/receivers/rtl/unit%3A0123456789abcdef0123456789abcdef",
	"namespaceState": "resumed",
	"restoredTuning": { "restored": true, "reason": "same receiver" }
}
```

- `key` and `strength`: `unit:<unitId>` (the sdr-host's stable unit id, kept across sdr-host
  restarts and image updates) or `serial:<vendor>:<product>:<serial>` (the dongle's USB ids and
  serial, only for a serial that is not a shared factory default such as `00000001`) are a
  `unit`; `source:<source>|model:<tunerType>:<gainCount>` (`rtl_tcp` header only) is a `model`,
  shared by every dongle of that model on that source; `unknown` means nothing usable was
  reported. The sdr-host's `receiverId` changes at every sdr-host restart and never forms a key;
  an sdr-host without `unitId` (an older one) gives the `model` key. Every part is validated
  (letters, digits, `.`, `_`, `-`, bounded length); anything else is dropped, which only weakens
  the identity.
- `serial` (as validated) and `candidateLabel` are present only when known.
- `learnedStateNamespace`: where the spectrum engine state and occupancy of this receiver live,
  relative to the scanner state directory; null while the receiver is unknown.
- `namespaceState`: `fresh` (new receiver), `resumed` (its own earlier state), `adopted` (a copy
  of learned state taken over once: the state saved before receiver namespacing, or, for a unit
  identified for the first time, what the source learned under its `model` key) or `none`
  (unknown receiver: nothing learned applies, nothing is written). The state saved before
  namespacing goes to a `unit` key, or to the `model` key only on a source without an sdr-host;
  the original files stay for an older version.
- After a connect the identity waits for the sdr-host's first answer (or failure) since that
  connection, at most 7 s by default (three sdr-host request timeouts plus 1 s). Until then
  `receiver` still shows the last identified receiver and its learned state stays applied, but
  nothing is saved. The same receiver again resumes without any change to the spectrum engine;
  another receiver switches to its own state. Learned state that cannot be saved yet (the scanner
  store not writable) is kept in memory for its receiver and saved once the store is writable.
- While a tracked source's receiver is not identified (unknown, or in that window), a retune
  with `applyToMyTuning` applies no band gain and keeps your gain: the gain it would replace
  could not be saved for the right receiver. This is the intended safe answer; the log line
  `Band gain not applied: the receiver is not identified yet` carries the reason
  `receiver not identified`.
- `restoredTuning`: whether the tuning accepted through the API or the relay was replayed on
  this connection, and why (`same receiver`, `this receiver's tuning from earlier`, `another
receiver: configured tuning`, `receiver unknown: nothing restored`, ...). It is replayed only to
  the receiver it was accepted on, except that a same-model unit may get it until the sdr-host
  identity settles (never corrected on a candidate endpoint without sdr-host). Tuning accepted
  while the source's receiver is unknown (the first connection's receiver not identified yet,
  or an unidentifiable one) belongs to no receiver: it is dropped, not replayed on a later
  connection.

`GET /api/agent/status` carries a compact `receiver` per source: `strength`, `learnedState`
(the `namespaceState`) and `tuningRestored`.

**Stall watchdog (rtl_tcp U8_IQ sources).** An rtl_tcp IQ stream never pauses while
it is healthy. After a session has delivered payload, a gap of `stallTimeoutMs`
(source config, default 15000, `0` disables) means the peer is dead or the
connection is half-open, e.g. a rebooted host that never sent FIN. Core then drops
the connection: `connected` becomes `false`, `lastError` reads
`No data from source for <n>ms (stall watchdog <timeout>ms); reconnecting`, and
the normal reconnect/backoff path runs. A successful reconnect clears `lastError`
and resets `reconnectAttempts`. Tuner sync runs on the new session's first payload
(not on connect), so nothing is written to an rtlmux whose upstream is still down.
Without this, such a source stayed `connected: true` with activity `stale`
indefinitely. TCP keepalive is enabled too, but it only detects a dead peer, not a
live rtlmux with a dead upstream. The watchdog does not apply to recordings,
`sdrpp-network` or audio sources, rtl_tcp sources with a format other than
`U8_IQ`, a session that has not streamed yet (it stays connected and reports
`stale`), or time spent `paused` by local backpressure. `POST /api/sources`
accepts `stallTimeoutMs` (integer, `0` or 1000–600000) and validates the whole
body with the config schema (`400 VALIDATION_ERROR` on failure).

#### POST /api/sources

Add a new source.

```bash
curl -X POST http://localhost:9000/api/sources \
  -H "Content-Type: application/json" \
  -d '{
    "id": "rtl-pi",
    "type": "rtl_tcp",
    "host": "<pi-address>",
    "port": 1234,
    "caps": {
      "kind": "iq",
      "sampleRate": 2048000,
      "format": "U8_IQ",
      "exclusive": false
    }
  }'
```

The core waits for the first connection attempt before it answers.

**Response** (201 Created): `source` is the new source's basic status (`id`, `type`, `url`,
`connected`, `bytesReceived`, `dataRate`, `reconnectAttempts`, `caps` and the optional activity,
signal and endpoint fields). It omits the `consumers`, `assignments` and `available` fields that
each [`GET /api/sources`](#get-apisources) entry adds.

```json
{
	"message": "Source 'rtl-pi' added successfully",
	"source": {
		"id": "rtl-pi",
		"type": "rtl_tcp",
		"connected": true,
		"...": "..."
	}
}
```

A source with the same `id` answers `409 SOURCE_EXISTS`; a failed connection answers
`400 SOURCE_CONNECTION_ERROR` with the reason in `message`.

#### POST /api/sources/:id/pause and POST /api/sources/:id/resume

Stop or restart pulling the receiver's IQ without removing the source. Both are writes,
so in protected mode they need the same admission as every other write (`401` without
it). Pause takes no body; resume takes an optional JSON body `{ "restoreTuning": true }`
(a boolean, default `false`; any other key or type answers `400 INVALID_RESUME_REQUEST`).

```bash
curl -X POST http://localhost:9000/api/sources/rtl-pi/pause
curl -X POST http://localhost:9000/api/sources/rtl-pi/resume
curl -X POST http://localhost:9000/api/sources/rtl-pi/resume \
  -H 'content-type: application/json' -d '{"restoreTuning":true}'
```

**Pause** closes the receiver connection cleanly (the core ends the stream and waits up to
2 s for the receiver to close its side) and never reconnects while paused: no backoff
retry, no stall watchdog. The source keeps its registration, caps, stream and decoder
assignments. Decoders on it are suspended with reason `source-paused`, running and
starting scanner jobs wait in `paused` (reason `source-down`) as after a dropout of a
running job (a starting job is not failed), an identify job (starting or running) ends
`cancelled` with reason `source-paused` and the results so far (never `failed`), the channelizer drops its channels as on a
disconnect, and live audio releases its pipeline (status `pipelineHealth: "stopped"`,
`suspendedReason: "source-paused"`, no automatic restart) while keeping its settings and
its listeners.
New scanner jobs, identify requests and job resumes on a paused source answer
`409 SOURCE_PAUSED`; an IQ snapshot running at the pause ends early, and a new one answers
`503 SOURCE_PAUSED` (`message`: "The receiver feed is paused; resume it first"). The pause is saved in `<stateDir>/source-feed.json`, so after a
core restart the source registers without connecting and its log says it is paused.

**Resume** makes one connection attempt. On success the feed is live again; suspended
decoders, waiting scanner jobs and live audio (with the same frequency, mode and squelch)
then continue. If the receiver cannot be reached the answer is
`503 SOURCE_RESUME_FAILED`, the feed reads `error` and the source stays paused (also
across a restart); call resume again to retry.

What a resume writes to the receiver depends on the body:

- **Plain resume** (no body, or `restoreTuning: false`) writes no centre frequency, sample
  rate, gain mode or gain, and no configured `sources[].tuner` gain, whatever
  `tuner.reconnectPolicy` says. Pausing is how you hand a shared dongle to another client:
  SDR++ connected through rtlmux (or straight to the receiver) can retune it while WaveKit
  is paused, and rtl_tcp cannot report its tuning, so WaveKit adopts what it finds instead
  of pulling the receiver back. The tuner state keeps the last known values, but
  `frequency`, `sampleRate`, `gainMode` and `gain` are listed in `unknownFields` until they
  are set again (through the API, the relay or a restore). The values accepted before the
  pause are no longer restored on a later dropout either, and no later dropout reconnect
  writes the configured gain until a restore resume (a value set through the API or the
  relay afterwards is restored as usual); changing the source's configured `tuner` gain
  does not lift that hold either. Under `reconnectPolicy: reset` a later dropout does not
  return state or caps to the configured baseline either: the last known values stay, in
  `unknownFields` (with any value the reset discards), and rate adoption goes on. Relay commands are written only when they arrived
  after the latest pause. When the rate-truth check then measures a sustained rate within
  1.5 % of one common rtl_tcp rate (0.25, 1.024, 1.536, 1.792, 1.92, 2.048, 2.16, 2.4, 2.56,
  2.88 or 3.2 Msps), that rate is adopted into the tuner state and the caps (it stays in
  `unknownFields`: measured, not commanded, and is listed in `measuredFields` while the state
  shows it); the match is retried as the measurement
  settles, so a first estimate between two rates is adopted once it converges. Scanner side: a lease recovery queued for the source (a job
  that ended while the feed was paused, or a crashed sweep) is settled without writing its
  pre-pause snapshot, a gain restore owed after a lost band-gain lease is dropped, and no
  band gain is applied; a sweep that held the source keeps its lease but does not hop: it
  waits in `paused(resumed-without-retune)`, with the source's decoders running, until
  `POST /api/scanner/jobs/:id/resume` (Resume scan) sends it to its current hop, and its
  release no longer puts back the pre-pause tuning. Its hops after Resume scan run without a
  band gain (a job's own `tuner.gainTenthsDb` is still written), and nothing is restored when
  it ends: the pre-pause tuning and the operator gain saved before a band gain are forgotten.
  Another job taking its lease leaves it held, also once that job ends. So does every other sweep on the source
  that would take the tuner on its own: one waiting to auto-resume after an operator or
  relay write (`preempted-operator`, `preempted-relay`), one waiting for another job's lease
  (`preempted-job`), and one due to resume after a core restart (`resume.onBoot`). A sweep
  you paused (`paused(operator)`) stays as it is; in-window and passive jobs, which never
  tune, resume as usual. TEST_MODE 0
  (the scanner's own marker) is still sent when a marker may be open.
- **A plain resume on a free receiver** takes the tuning back as a restore resume would:
  while the sdr-host's rtlmux client list ([`GET /api/resources/sdr-hosts`](#get-apiresourcessdr-hosts))
  holds exactly one client while this core's connection is up, and no
  [tuner relay](#tuner-relay) client is attached, the core writes its held centre and sample
  rate again (accepted before the pause, else declared; `tuner.writeDeclaredTuningOnConnect`
  `false` still keeps the declared ones off), and a later dropout reconnect writes the
  configured gain again. That one client is this connection whether or not its port matches
  this connection's local port (rtlmux sees the core's address after any NAT, which may rewrite
  the port); `resumeOutcome` says which. Each sdr-host answer must be at most two poll intervals and
  a request timeout old (8 s with the defaults); the client list it carries may be older (below). Anything else
  leaves the tuning as found: two or more clients on rtlmux, zero clients, an sdr-host whose
  API host is not the host the IQ connection uses, no sdr-host (or
  `resources.sdrHostPoller` off), an answer that fails or is too old, or a relay client. The
  sdr-host serves the client list of its own last rtlmux stats poll, which can be older than the
  answer, so a free answer counts only when the list itself is newer than the connection and the
  last doubt on the centre or rate: the core takes the list as no newer than the poll's start
  minus the list's age the answer reports (`sampling.stats.ageMs`) minus 3 s for the sdr-host's
  own stats request (the age is measured on the sdr-host's clock and the 3 s is a fixed bound, so
  a clock offset between the hosts does not matter), or minus 33 s when the answer reports no age (the sdr-host serves a list until
  it is 30 s old). With a working sdr-host the take-back comes a few seconds after the
  connection. A list taken before this connection (which may name only another client, SDR++
  say) never counts, and a client that joins and retunes is not fought on an older list: after an
  untracked retune the receiver reads as another client's until a newer answer says free. It is
  re-read at every poll: a client that joins later puts the hold back, one that leaves gives the
  tuning back. `resumeOutcome` on
  the tuner state says which: `{ outcome, reason, message }` with `outcome` `restored` or
  `left-as-found` and `reason` `port-matched` ("receiver free (only this connection): tuning
  restored"; the one client has this connection's port), `sole-client` ("receiver free (one
  client, port not matched): tuning restored"; its port is another or not listed),
  `another-client` ("another client on the receiver: tuning left as found"; two or more clients
  are listed, each with its own entry),
  `clients-unknown` ("receiver clients unknown: tuning left as found"), `relay-attached`, or
  `operator` after [`POST /api/tuner/:sourceId/take-back`](#post-apitunersourceidtake-back);
  present from the plain resume until a restore resume.
- **Restore resume** (`restoreTuning: true`) writes the accepted pre-pause tuning back on
  the first payload, whatever `tuner.reconnectPolicy` says (even `reset`; a later dropout
  follows the policy again): the configured gain, then every accepted field (frequency,
  sample rate, gain mode, gain and the others), the scanner's queued lease recovery and
  owed gain restore, and a band gain the receiver had before the pause; a sweep waiting in
  `paused(source-down)` continues with its next hop. The held feed's
  `restoreTuning` shows what it writes. A centre or rate with nothing accepted to write
  (after a plain resume dropped the pre-pause values, or nothing was ever set) gets the
  declared one from the source's config or caps, unless
  `tuner.writeDeclaredTuningOnConnect` is `false`.

**SDR++ through the tuner relay or through rtlmux.** With the
[tuner relay](#tuner-relay) enabled, SDR++ connected to the relay is seen: its commands
become the operator's tuning even while the source is paused, and every resume, plain or
restore, writes the commands made during the pause (the relay forwards nothing while the
source is down). SDR++ connected through rtlmux talks to the dongle directly: WaveKit sees
none of its commands, which is why a plain resume writes nothing.

When saving `source-feed.json` fails, the answer carries `persisted: false` (the change
holds until the core restarts, and the core logs a warning); a repeated pause or resume
retries the write and answers `persisted: true` once it succeeds.

Both are idempotent: a repeated call answers `200` with `changed: false`. An unknown id
answers `404 SOURCE_NOT_FOUND`; a recording source answers `409 SOURCE_FEED_UNSUPPORTED`.

**Response** (200 OK):

```json
{
	"id": "rtl-pi",
	"changed": true,
	"persisted": true,
	"feed": { "state": "paused", "since": "2026-10-31T09:00:00.000Z" }
}
```

**Resume failure** (503):

```json
{
	"error": "ServiceUnavailable",
	"code": "SOURCE_RESUME_FAILED",
	"message": "The receiver could not be reached; resume again to retry",
	"id": "rtl-pi",
	"feed": {
		"state": "error",
		"since": "2026-10-31T09:00:05.000Z",
		"error": "The receiver could not be reached; resume again to retry"
	}
}
```

**The `feed` field.** Every network source in [`GET /api/sources`](#get-apisources) (and the
`source` of `POST /api/sources`) carries `feed: { state, since, error?, restoreTuning? }`;
recordings omit it. `state` is `live` (connects and reconnects as usual), `paused`,
`resuming` (a resume is dialling) or `error` (the last resume failed; `error` holds the
fixed message above). Any state other than `live` holds consumers back. `since` is when the
state began. `restoreTuning` (`{ centerFreq, sampleRate?, gainMode?, gain? }`, Hz and tenths
of a dB) appears while the feed is not `live` and the core knows an accepted centre: it is
what a restore resume writes back (including relay commands made during the pause). It is
absent after a restart (the pause is saved, the tuning is not) and after a plain resume left
the tuning unverified; then only the plain resume is meaningful.

#### DELETE /api/sources/:id

Remove a source. A paused source's pause is forgotten: added again, it starts live.

```bash
curl -X DELETE http://localhost:9000/api/sources/rtl-pi
```

**Response** (200 OK):

```json
{
	"message": "Source 'rtl-pi' removed successfully",
	"id": "rtl-pi"
}
```

### Regional display registry

Read-only display metadata uses normal API admission in protected mode and is
also mounted by the standard legacy composition. It changes no scanner ranges,
decoder defaults or receiver controls. The initial production family is US FRS,
with `state: "unavailable"`, `reason: "evidence-pending"` and no numeric rows.
Current source bytes, effective-date evidence and the simplex frequency
representation remain unverified; this API confers no regulatory permission.

| GET endpoint             | Required query              | Optional query             |
| ------------------------ | --------------------------- | -------------------------- |
| `/api/regional/families` | `region`                    | none                       |
| `/api/regional/channels` | `region`, `family`          | `offset` (0), `limit` (64) |
| `/api/regional/resolve`  | `region`, `family`, `alias` | none                       |

Regions are `EU`, `US`, `CA`, `AU`, `NZ`, `JP`, `CN`. Explicit selection is
separate from national dataset applicability; no location or cross-region
fallback is inferred. US families returns one unavailable FRS manifest; US
channels/resolve returns unavailable. Other accepted regions return unsupported.
A syntactically valid unknown family returns 404 with a present provider.
An intentionally mounted null provider returns 503; an omitted dependency leaves
these routes unmounted. Empty verified data, unavailable data and infrastructure
failure are distinct states.

Query parsing rejects unknown/duplicate decoded keys, malformed escapes/UTF-8,
empty pairs and overflow; it decodes exactly once. Literal `+` means a space,
while `%2B` is a literal plus. Aliases are bounded printable ASCII, trimmed,
space-collapsed and ASCII-lowercased. Ambiguous aliases return all candidates.
Offset is 0–1024; limit is 1–128. Queries are bounded to 1024 ASCII bytes and four
pairs, and actual response bytes to 128 KiB. All local responses use `no-store`.

Exact-route HEAD/POST/PUT/PATCH/DELETE are denied with 405 and `Allow: GET`;
HEAD has no body. Accepted positive/noncanonical Content-Length or any
Transfer-Encoding is rejected with 400 before method denial, query parsing or
provider reads. Empty framing proceeds to method denial before required GET
query validation. Root admission, including unsafe-session CSRF/origin checks,
comes first. OPTIONS and unmatched paths retain existing root/CORS behavior.
Parser/router/transport failures outside the child route are not local errors.

Local errors have fixed `{error, code, message}` fields: 400
`REGIONAL_INVALID_REQUEST`, 404 `REGIONAL_FAMILY_NOT_FOUND`, 405
`REGIONAL_METHOD_NOT_ALLOWED`, or 503 `REGIONAL_UNAVAILABLE`. Root admission
keeps its existing code-only body and headers. Full contract and evidence gates:
[regional registry specification](specs/regional-display-registry/design.md).

### Station

#### GET /api/station

The live station identity. Values come from four layers, highest first:
environment (`WAVEKIT_STATION__*`; `WAVEKIT_COUNTRY` sets `station.country`) >
YAML (`station.*`) > UI (written by [`PATCH /api/station`](#patch-apistation)) >
default (unset). Every field carries `{ value, provenance }` with provenance
`default`, `yaml`, `env` or `ui`; unset values are `null`. `country` is ISO 3166-1
alpha-2 (uppercase). `effectiveCountry` is the effective country or `null`: it is
never derived from the coordinates. `region` is the existing coarse band region.
`revision` is the revision of the persisted UI layer (0 when nothing was written);
send it as `If-Match`. `writable` is true when `PATCH /api/station` is mounted
and storage opened for edits. Both are optional in `@wavekit/api-types` (older cores omit them).
`HEAD` returns the headers only; `Cache-Control: no-store`. Mounted in protected
and legacy composition under the normal API admission.

`lat` and `lon` form a pair. When the environment or YAML sets either of them,
both are pinned and the configured values are used as they are (a configured
half pair stays a half pair, as before the 2026-10-16 core); otherwise a UI pair applies only
when both halves are stored. The effective pair (when both are set) is passed to
readsb as `--lat`/`--lon` (a complete valid readsb option pair still wins) and is
the origin of [`GET /api/coverage`](#coverage); no other decoder receives station
data.

```json
{
	"name": { "value": "Home", "provenance": "ui" },
	"lat": { "value": 48.85, "provenance": "yaml" },
	"lon": { "value": 2.35, "provenance": "yaml" },
	"altM": { "value": null, "provenance": "default" },
	"callsign": { "value": null, "provenance": "default" },
	"country": { "value": "FR", "provenance": "env" },
	"effectiveCountry": "FR",
	"region": "EU",
	"revision": 3,
	"writable": true
}
```

#### PATCH /api/station

Sets or clears UI values of the station. Mounted only in protected access
mode: in legacy mode the route is absent (404) and `GET /api/station` reports
`writable: false`. A request needs an authenticated session or device, checked
before the body is parsed; a denial keeps the access code-only body and headers.

Body: a JSON object (at most 4,096 bytes) with at least one of `name`, `lat`,
`lon`, `altM`, `callsign`, `country`. A present key sets the UI value, validated
like the YAML `station` block (`name` 1–256 characters and `callsign` 1–128 after
trimming, `lat` −90..90, `lon` −180..180, `altM` finite, `country` a known
uppercase ISO 3166-1 alpha-2 code); `null` clears it; an absent key is unchanged.
`lat` and `lon` must be set or cleared together. Optional `If-Match: "<revision>"`
(quotes optional) makes the write conditional on the current `revision`.

```bash
curl -X PATCH http://localhost:9000/api/station \
  -H 'Content-Type: application/json' -H 'If-Match: "3"' \
  -d '{ "name": "Roof", "callsign": "F1ABC", "altM": null }'
```

**Response** (200) `StationUpdateResult`: `station` (the new identity, as in
`GET`), `revision`, `changed` (fields whose effective value changed, in field
order), `appliesOnRestart` (`["readsb"]` when the effective location changed; it
concerns readsb instances without their own complete `lat`/`lon` options, which
keep using those),
`restartRequired` (`["country"]` when the country changed) and `coverageCleared`.
A write always bumps `revision`, even when no effective value changed.

| Code                        | HTTP | When                                                                                                                                     |
| --------------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `STATION_UPDATE_INVALID`    | 400  | Not a JSON object, malformed JSON, over 4,096 bytes, wrong content type, no or unknown field, invalid value, half a pair, bad `If-Match` |
| `STATION_FIELD_PINNED`      | 409  | A field in the body is set by YAML or the environment (`fields` lists them); checked after the shape and values                          |
| `STATION_REVISION_MISMATCH` | 412  | `If-Match` is not the current `revision`                                                                                                 |
| `STATION_STORE_UNAVAILABLE` | 503  | The store is read-only or a write failed, the service is closed, or the revision counter is exhausted                                    |

Error bodies are `{ error, code, message, fields? }` (`fields` on 409, and on 400
when the invalid fields are known); nothing changes when a request fails. Checks
run in this order: the body's shape and every value (400), pinned fields (409),
the `lat`/`lon` pair (400), then `If-Match` (412). `lat` and `lon` are pinned
jointly: when YAML or the environment sets either, both are pinned, so with only
`station.lat` in YAML a body `{ "lon": 2.35 }` is a 409 with `fields: ["lon"]`
(not a half-pair 400).

Persistence: the UI layer lives in `<stateDir>/station.json` (per field: value,
provenance `ui` and write time; schema version 1, at most 4,096 bytes). It is
written to a temporary file, synced and renamed before the change applies; writes
are serialised. A missing file is an empty layer. A corrupt, oversized or
other-version file is logged once, moved aside to `station.json.corrupt-<ms>`
(one kept) and loads empty. If the read or move fails, the file stays in place,
`writable` is false and PATCH returns 503 until a restart can load or move it.
The empty layer (also after
an unreadable file, and at a later start while only the quarantined copy is left)
starts at a `revision` of the clock in ms × 1,000, or one above the lost file's
`revision` when that is still readable and higher (the clock seed alone when that
would not be a safe integer), so an `If-Match` taken before cannot match a later
write. This is not guaranteed if the clock went back across the store loss.
Temporary files a crash left behind (`station.json.<pid>.tmp` of another process,
untouched for 60 s; at most 16 per start) are removed at startup. The file is read
in both access modes, so UI values written in protected mode still apply in legacy mode,
where they cannot be changed.

When a change applies:

- `GET /api/station` changes at once; the [estimate](#get-apistationestimate)'s
  `stationConfigured` at its next computation (it is cached for 60 s).
- Coverage takes the new origin at once. A move of more than 1 km, or setting or
  clearing the location, clears the coverage map (`coverageCleared: true`); a
  smaller move keeps it.
- readsb reads the location at its next start (a decoder restart or a WaveKit
  restart); a running readsb keeps its arguments.
- `country` applies to the band plans' `effectiveCountry` at the next WaveKit
  restart (`restartRequired: ["country"]`).

#### GET /api/station/estimate

A visibly approximate receiver location derived from the positions the
aircraft, vessel, APRS and mesh trackers currently hold. It is never
authoritative (`authoritative: false`): coverage, decoders, band plans and the
station layer never use it, and it is computed whether or not a station location
is configured. `HEAD` is supported; `Cache-Control: no-store`.

Each tracked entity with a valid position (finite, in range, not exactly (0, 0))
no older than 4 hours by its own position time contributes once, with a weight:

| Entity                                                                 | Weight                |
| ---------------------------------------------------------------------- | --------------------- |
| Mesh node heard directly (`hopsAway` 0, not via MQTT)                  | 4                     |
| Mesh node heard over RF through relays (`hopsAway` > 0 or unknown)     | 1                     |
| Mesh node last heard via MQTT                                          | 0 (never contributes) |
| APRS station (`kind: "station"`) whose path has no `*` marker          | 2                     |
| APRS station heard through a digipeater (a path element ends with `*`) | 1                     |
| APRS object or item                                                    | never                 |
| Vessel, aircraft                                                       | 1                     |

An aircraft's position time is `lastUpdated` minus `seenPos`, as in coverage.
Above 8,000 contributors the newest positions are kept. The estimate is the
weighted geometric median on the sphere (Weiszfeld, at most 50 iterations). It is
available with at least 10 contributors or at least 3 direct ones (weight 4 or
2); otherwise `reason` is `too-few-positions`. `degenerate` means no unique
median (for example antipodal positions). `lat` and `lon` are rounded to 0.05°
(about 5.6 km of latitude; `lon` in [−180, 180)). `uncertaintyKm` is the weighted
median distance of the contributors from the estimate, rounded up to a multiple of
5 km and at least 10 km. `basis` counts contributors per fleet; a tracker that is
absent or fails counts 0.

The estimate is computed on request only and cached for 60 s (`cachedUntil` =
`computedAt` + 60 s); concurrent requests share one computation. A failure is not
cached and answers 500 `{ error, code: "STATION_ESTIMATE_FAILED", message }`.

```json
{
	"available": true,
	"reason": null,
	"lat": 48.85,
	"lon": 2.35,
	"uncertaintyKm": 45,
	"basis": { "aircraft": 212, "vessels": 0, "aprs": 14, "mesh": 3 },
	"computedAt": "2026-10-16T12:00:00.000Z",
	"cachedUntil": "2026-10-16T12:01:00.000Z",
	"authoritative": false,
	"stationConfigured": false
}
```

When unavailable, `lat`, `lon` and `uncertaintyKm` are null and `reason` is set.

### Band plans

Layered display band plans: a read-only built-in pack per region (`builtin-eu`,
`builtin-us`, `builtin-ca`, `builtin-au`, `builtin-nz`, `builtin-jp`,
`builtin-cn`), up to 8 imported packs (`imported-` plus 12 hex digits; SDR++, SDR# or Gqrx), and
an operator layer (`operator`) that always sits above the ordered stack. A `null`
stored stack follows the default: the built-in pack of the scanner `region`.
Operator edits override single fields of a pack band without changing the pack.
`context` carries that `region` and `effectiveCountry` (`station.country` or
`null`; never derived from coordinates). Imported data is always
`community-unverified`. State lives in `<stateDir>/bandplans/state.json` (4 MiB
cap). A storage failure never stops the core: reads return
`store: { state: "unavailable" }`, the default stack and no stored layers, and
writes fail with 503 `BANDPLANS_UNAVAILABLE`. In legacy mode the store is opened
read-only: no lock, no directory or file is created, and an existing state file is
only read. If no state file exists there, the store is the empty default with
`storeId: null` and revision 0; writes are not mounted, so this token is never
sent back. Any other available store reports its persisted UUID. Changes are
announced on the [`bandplans` WebSocket channel](#bandplans-channel) in both
access modes.

The scanner plans from the effective list derived from the stack: for each
enabled built-in pack, in stack order, that region's built-in scanner plans,
minus any band with a stored `hidden: true` edit and any plan id already taken.
Under the default stack this equals the built-in list. Other edits, imported
packs and operator bands leave that list unchanged. A sweep can still apply
their [skip ranges](#post-apiscannerplan) with `skipBandPlanSkips: true`. A stack change
applies at the next scanner job create, patch or preview. A running sweep and a
resumed job (explicit, automatic or after a restart) keep the plans they were
admitted with. Preset `applicable` and `issues` are checked against the same
list; see [scanner band plans](engineering/scanner-rules.md#presets-and-bandplans).

Reads are mounted in both access modes under the normal API admission. Writes and
imports are mounted only in protected mode (`capabilities.writable: true` in the
stack view); they need an authenticated session or device, re-checked after body
validation and immediately before the write is admitted. A denial keeps the
access code-only body and headers.

| Method   | Path                                              | Purpose                                                                                                     |
| -------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `GET`    | `/api/bandplans`                                  | Stack view: store token, context, stack, packs, operator bands, edits, orphaned edits, limits               |
| `GET`    | `/api/bandplans/resolved`                         | Resolved bands with layer, uncovered `segments`, edited fields and provenance; `shadowed` and `hidden` keys |
| `GET`    | `/api/bandplans/packs/:packId`                    | One built-in or imported pack as shipped or imported, without edits                                         |
| `GET`    | `/api/bandplans/presets`                          | Built-in presets for the region, then operator presets, with `applicable` and `issues`                      |
| `GET`    | `/api/bandplans/presets/:presetId/job`            | `{ presetId, region, spec, issues }`; `spec` is a scanner job body                                          |
| `PUT`    | `/api/bandplans/stack`                            | Replace the stack: `entries` of `{ packId, enabled }` (16 max)                                              |
| `DELETE` | `/api/bandplans/stack`                            | Return to the default stack                                                                                 |
| `PATCH`  | `/api/bandplans/packs/:packId/bands/:bandId/edit` | Edit a band: `set` (fields or `null`), `reset` (field names)                                                |
| `DELETE` | `/api/bandplans/packs/:packId/bands/:bandId/edit` | Drop every edit of one band                                                                                 |
| `DELETE` | `/api/bandplans/packs/:packId/edits`              | Drop every edit of one pack                                                                                 |
| `DELETE` | `/api/bandplans/packs/:packId`                    | Delete an imported pack (built-ins are read-only)                                                           |
| `POST`   | `/api/bandplans/operator-bands`                   | Create an operator band (`band`); 201                                                                       |
| `PUT`    | `/api/bandplans/operator-bands/:bandId`           | Replace an operator band (`band`)                                                                           |
| `DELETE` | `/api/bandplans/operator-bands/:bandId`           | Delete an operator band                                                                                     |
| `POST`   | `/api/bandplans/imports/preview`                  | Parse an SDR++, SDR# or Gqrx file; persists nothing                                                         |
| `POST`   | `/api/bandplans/imports`                          | Commit a previewed import; 201                                                                              |
| `POST`   | `/api/bandplans/imports/preview-url`              | Fetch an allowlisted https URL once and preview it; persists nothing                                        |
| `POST`   | `/api/bandplans/packs/:packId/check-update`       | Re-fetch a URL-imported pack and diff it against the committed pack; persists nothing                       |
| `POST`   | `/api/bandplans/presets`                          | Create an operator scan preset (`preset`); 201                                                              |
| `PUT`    | `/api/bandplans/presets/:presetId`                | Replace an operator preset (`preset`)                                                                       |
| `DELETE` | `/api/bandplans/presets/:presetId`                | Delete an operator preset                                                                                   |

Every write except the preview carries `expected: { storeId, revision }` from the
latest `store` in a read or write response; bodies reject unknown keys. A missing
token returns 428 `BANDPLANS_PRECONDITION_REQUIRED`; a stale one returns 409
`BANDPLANS_CONFLICT` with `details.current` holding the current token. Successful
writes return `{ view, createdId }`: the new stack view and the id of a created
pack, operator band or preset (otherwise `null`), with 201 for creates and 200
otherwise. Pack-edit routes take built-in or imported pack ids; the operator layer
is changed through `/operator-bands` instead (`operator` there returns 400).

#### Import a band plan

Import preview takes `format` (one of `capabilities.importFormats`), `fileName`, `contentBase64` and
`groupOverrides` (`{ sourceType, group }`, 64 max). It returns the file metadata,
`sha256` of the decoded bytes, `previewDigest`, proposed bands and a skip/mapping
report. `previewDigest` is a SHA-256 binding the file bytes and the set of
`groupOverrides` (override order does not matter); `sha256` stays the hash of the
file bytes alone. Commit repeats those fields and adds `expected`, `previewDigest`
from the preview, `name`, `author`, `licence`, `keepColourHints`,
`replacesPackId` (re-import keeping the pack id and its edits, or `null`) and
`addToStack`. Other bytes or other overrides than the ones previewed return 409
`BANDPLANS_IMPORT_MISMATCH` and change nothing. Presets are `{ name, job }` where
`job` is a closed subset of the scanner job spec with at least one bandplan or range. Built-in
presets (`builtin-<plan id>` per scanner plan, plus a few combinations) are
derived from the region and read-only (409 `BANDPLANS_READ_ONLY`).

Limits: JSON bodies 64 KiB, import bodies 1.5 MiB, decoded import files 1 MiB and
4096 rows, 512 bands per pack, 256 operator bands, 1024 edits, 64 presets. All
limits are returned in the stack view under `limits`.

Import formats: `capabilities.importFormats` lists the formats this core
parses: `sdrpp-json` (SDR++ band plan JSON), `sdrsharp-xml` (SDR# `BandPlan.xml`) and
`gqrx-csv` (Gqrx `bandplan.csv`). A format the core does not parse is 422
`BANDPLANS_IMPORT_INVALID`. Files are uploaded in the request body, or fetched by
core from an allowlisted URL (below). Imports, like every band-plan write,
need protected mode. The
imported pack's provenance records the file's `format`; state written before the 2026-10-16 core
reads as `sdrpp-json`.

- `sdrsharp-xml`: strict UTF-8 (a BOM is stripped; UTF-16 is rejected). The root
  must be `ArrayOfRangeEntry`; each `RangeEntry` child is one row
  (`minFrequency`, `maxFrequency`, `mode`, `step`, `color` attributes; the element
  text is the name). Any other child is a `malformed-row` skip. A hand-written,
  single-pass reader with fixed bounds: no DOCTYPE, entity declaration, CDATA or
  processing instruction after the optional `<?xml ...?>` declaration (each is
  422 with reason `xml`, and file content is never echoed); depth at most 4, at
  most 16 attributes of at most 1,024 characters, element text at most 1,024
  characters, comments at most 4,096 characters, names at most 128 characters,
  only the five predefined entities and numeric references of at most 12
  characters.
- `gqrx-csv`: strict UTF-8, lines split on LF (a trailing CR removed), blank and
  `#` lines skipped (not counted as rows), `start,end,mode,step,color,name` split
  on the first five commas and trimmed. A line over 1,024 characters or with fewer
  than six fields is a `malformed-row` skip; a header line counts as a row and is
  skipped.

Both use the SDR++ row rules (decimal integer frequencies, edges, ranges, text,
duplicates), map `step` to `stepHz` and `color` (`AARRGGBB`, `RRGGBB`, `#RRGGBB` or
`#AARRGGBB`) to a `#rrggbb` colour hint, use the mode text as the `sourceType` for
group mapping, and return preview `meta` all null. Mode map (case-insensitive,
trimmed; anything else is no mode):

| File mode                                         | Band mode |
| ------------------------------------------------- | --------- |
| `AM`                                              | `am`      |
| `FM`, `NFM`, `Narrow FM`                          | `nfm`     |
| `WFM`, `WFM (mono)`, `WFM (stereo)`, `WFM (OIRT)` | `wfm`     |
| `USB`, `LSB`, `DSB`                               | same      |
| `CW`, `CW-L`, `CW-U`, `CWL`, `CWU`                | `cw`      |
| `RAW`                                             | `raw`     |

Parsing a 1 MiB, 4,096-row file takes about 27 ms (SDR#) and 11 ms (Gqrx) on the
development Mac.

#### Import from a URL

Import by URL. Protected mode only, mounted with the other writes and
re-authorized before any fetch. `capabilities.urlImportHosts` lists the host
allowlist (`raw.githubusercontent.com`) when URL import is on and `[]`
otherwise (legacy mode, or no fetcher). `POST /api/bandplans/imports/preview-url`
takes `{ url, format, groupOverrides }`, fetches the URL once and answers the
usual import preview plus `sourceUrl` and the fetched file as `contentBase64`.
Commit it through `POST /api/bandplans/imports` with `sourceUrl` added; the
`previewDigest` then also binds the URL, and the pack's provenance records
`sourceUrl`. A commit with `sourceUrl` must match a URL preview this core issued
in the last 15 minutes (at most 32 remembered, oldest dropped) for the same
digest, URL and bytes, and uses it up; otherwise it is 409
`BANDPLANS_IMPORT_MISMATCH` (a client cannot claim a URL it did not fetch
through core). A commit without `sourceUrl` computes exactly the earlier digest.

Group overrides. A commit stores its `groupOverrides` in the pack's
provenance (`provenance.groupOverrides`, sorted by `sourceType` as the digest
sorts them, at most 64; absent when there are none). This applies to uploads
and URL imports. A re-import with `replacesPackId` takes the overrides of the
new commit. `check-update` applies the stored overrides to the fresh file, so
the diff compares like with like. Packs stored before the 2026-10-16 core load unchanged and
are checked without overrides.

URL and fetch rules: `https:` only, no user info, no explicit port (also not
`:443`), no fragment (also not an empty `#`), at most 2,048 characters, and an
exact lower-case host from the allowlist (no IP literal). Since the 2026-10-16 core the request
schema judges the raw string as the fetcher does. A control character, space,
DEL, backslash or `#` is refused, and the authority must have no `:` or `@`.
One known difference fails safe. The schema still accepts a percent-encoded or
Unicode-dot host such as `https://%70lans.example.org/a` or
`https://plans。example.org/a`. The fetcher then refuses it, because it
requires the lower-cased raw authority to equal the parsed host name (422
`BANDPLANS_URL_REFUSED`). Core resolves the host
itself and refuses the URL if any resolved address is loopback, private (RFC
1918), link-local, CGNAT, unspecified, broadcast, multicast, reserved or
documentation space, IPv6 unique-local or link-local; IPv4-mapped
(`::ffff:0:0/96`) and NAT64 (`64:ff9b::/96`) addresses are refused as whole
blocks, so NAT64-only hosts cannot import. It connects only to the checked
address (no second lookup) with TLS verification and SNI for the host, follows
no redirect, accepts only status 200, sends no cookies, credentials or proxy
settings, asks for `identity` encoding and refuses a compressed body, accepts
only `text/plain`, `application/json`, `application/xml`, `text/xml`, `text/csv`
and `application/octet-stream`, stops past 1 MiB (also when `Content-Length`
announces more) and gives up after 10 s in total. One fetch runs at a time per
process. Logs carry the host and path, never the query string or response
bytes.

`POST /api/bandplans/packs/:packId/check-update` re-fetches the `sourceUrl` of a
URL-imported pack under the same rules (the host must still be allowlisted)
and answers `{ packId, sourceUrl, checkedAt, currentSha256, fetchedSha256,
upToDate, added, removed, changed, preview }`. Same bytes give `upToDate: true`,
empty lists and `preview: null`. Otherwise the file is parsed with the pack's
format and compared with the pack's imported bands by id: `added`, `removed` and
`changed` (each with its differing field names, sorted), each list sorted by
`startHz`, then id. `preview` is a URL preview to commit with `replacesPackId`
(operator edits are kept, as for a re-import). A file that no longer parses
answers its parser error. There is no automatic or periodic check. 404
`BANDPLANS_NOT_FOUND` for an unknown pack; 400 `BANDPLANS_INVALID` for a pack
without `sourceUrl`.

URL errors: 403 `BANDPLANS_URL_IMPORT_DISABLED` (URL import off), 422
`BANDPLANS_URL_REFUSED` (URL, address or media type refused), 502
`BANDPLANS_URL_FETCH_FAILED` (network, TLS, redirect or status), 504
`BANDPLANS_URL_TIMEOUT`, 413 `BANDPLANS_IMPORT_TOO_LARGE`, 503 `BANDPLANS_BUSY`
(another fetch is running).

Errors use `{ error: "BandPlansError", code, message }`: 400 `BANDPLANS_INVALID`,
404 `BANDPLANS_NOT_FOUND`, 409 `BANDPLANS_CONFLICT`, `BANDPLANS_READ_ONLY`,
`BANDPLANS_QUOTA` (also an oversized non-import body) or
`BANDPLANS_IMPORT_MISMATCH`, 413 `BANDPLANS_IMPORT_TOO_LARGE`, 422
`BANDPLANS_IMPORT_INVALID`, 428 `BANDPLANS_PRECONDITION_REQUIRED`, 503
`BANDPLANS_BUSY` or `BANDPLANS_UNAVAILABLE`. Full contract:
[band plans specification](specs/band-plans/design.md).

```bash
curl http://localhost:9000/api/bandplans/presets/builtin-pmr446/job
# then POST its "spec" to /api/scanner/jobs
```

### Receiver capabilities

`GET /api/receiver-capabilities` lists a page; `GET
/api/receiver-capabilities/:sourceId` reads one source. Both use normal protected
admission and are mounted in the standard legacy composition. Absent, null or
disposed provider means admitted 503, never a successful empty fallback.
A valid provider with no sources returns an empty page.

The page query accepts only `after` and `limit` (default 8, range 1–16).
`after` is an exclusive UTF-8 lexical boundary, not a retained inventory cursor.
A removed cursor remains usable; membership may change between pages. Every
selected candidate, including lookahead, is validated before any row is returned;
an unrepresentable current source fails the whole list. No rows are silently
omitted. Successful items share one synchronous capture time/snapshot token.
Tokens distinguish observations within one SourceManager lifetime and are not
hardware identities or durable identities across restart.

Source IDs preserve exact case/Unicode and must be scalar strings with 1–256
UTF-8 bytes and at most 100 decoded UTF-16 code units, without controls or
`/`, `\`, `?`, `#`. Encode route IDs once; encoded slash/backslash is rejected.
Double-encoded percent text is not decoded twice. The root router's existing
100-unit parameter limit remains: longer paths do not match feature handlers,
whereas an invalid cursor receives a local 400 after admission. Receiver query
`+` is literal, unlike regional form-query decoding. Single-source requests
accept no nonempty query. Item/page/error byte limits are 16 KiB/256 KiB/256 bytes.

The DTO separates command implementation and admitted REST argument policy from
transport applicability, peer advertisement, effective stream declarations and
physical readback. All 15 controls have unknown physical support and unknown
current values. Numeric policy ranges are API acceptance rules, not RF bounds.
A current literal 12-byte RTL0 header reports only raw uint32 `tunerType` and
`gainCount`; it supplies no model, gain table, presets or bias-T support.
Gain is in tenths dB; gain index is dimensionless. Delivery waiting/streaming/
stale/paused is independent of header validity. SDR++ and recordings do not
become unsupported hardware merely because RTL peer metadata is inapplicable.
Reads add no commands, probes, files, connections, subscriptions or source consumers.

Matched HEAD/POST/PUT/PATCH/DELETE returns 405 with `Allow: GET` before feature
ID/query/framing validation; HEAD is bodyless. GET rejects accepted positive
Content-Length or any Transfer-Encoding before input validation and evidence
reads; absent framing or length zero is allowed. Root admission comes first.
OPTIONS, extra segments, overlong router parameters and pre-routing decode/HTTP
parser failures retain existing root behavior. No unframed arbitrary-stream or
late-abort rollback guarantee is offered. Local responses use `no-store`.

Fixed errors use `{error: "ReceiverCapabilitiesError", code, message}` and
`RECEIVER_CAPABILITIES_` suffixes: 400 `INVALID_REQUEST`, 404 `NOT_FOUND`, 405
`METHOD_NOT_ALLOWED`, 503 `UNAVAILABLE`, `FAILED`, `CONFLICT` or `LIMIT`.
Unexpected response encoding/serialization failure uses 500 `FAILED`.
Root denial envelopes and headers remain unchanged. Full contract:
[receiver capabilities specification](specs/receiver-capabilities/design.md).

`sampleRatePresets` suggests sample rates worth offering: on `rtl_tcp`
sources `{ state: "suggested", provenance: "wavekit-rtl-rate-presets", valuesHz }`
with the fixed list 250000, 1024000, 1536000, 1792000, 1920000, 2048000,
2160000, 2400000, 2560000, 2880000 and 3200000 Hz (the CLI's list, each inside
the accepted sample-rate ranges); elsewhere `{ state: "not-applicable", reason:
"non-rtl-transport" }`. These are WaveKit suggestions, not receiver evidence:
they say nothing about the device or its model.

`gainTable` (always sent) suggests the gain steps of an RTL-SDR tuner.
It is `{ state: "suggested", provenance: "librtlsdr-tuner-gains", tuner,
valuesTenthsDb }` when three conditions hold: the session's current peer header
is `advertised`, its `tunerType` has a table, and its `gainCount` equals that
table's length. The values are the librtlsdr `rtlsdr_get_tuner_gains` list
(`RTL_TUNER_GAIN_TABLES`, tenths of dB, ascending), and a value's index is the
`gainIndex` the same librtlsdr would use. The tables are E4000 (type 1, 14
values), FC0012 (2, 5), FC0013 (3, 23), R820T (5, 29) and R828D (6, the same 29).
Otherwise the field is `{ state: "unknown", reason }`. The reason is checked in
this order: `header-not-advertised`, `no-gain-table` (FC2580 and unknown tuners,
whose librtlsdr list is only the placeholder 0), `unlisted-tuner-type`, then
`gain-count-mismatch`. On other transports it is `{ state: "not-applicable",
reason: "non-rtl-transport" }`. Like `sampleRatePresets`, it is a suggestion
matched on two advertised integers, not receiver evidence. The gain command's
validation (0–500) is unchanged. Ten listed values fall outside it (E4000 1,
FC0012 2, FC0013 7) and the command still rejects them. Tuning ranges are not
reported: librtlsdr has no per-tuner range table to match against.

### Tuner

[Tune](#post-apitunersourceidtune) · [Tune during a scan](#tune-and-a-scanner-job) ·
[Take back control](#post-apitunersourceidtake-back) · [Set frequency](#post-apitunersourceidfrequency) ·
[Change gain or sample rate](#additional-tuner-endpoints) · [Sample-rate restarts](#tuner-commands-during-a-sample-rate-restart)

#### GET /api/tuner

List tuner states for all RTL-TCP sources.

Relay-driven RTL-TCP commands (from SDR++ via the tuner relay) update these
states and will automatically switch control mode to `external` while the relay
has an active control client.

Tuner values are the last _commanded_ desired values, not hardware readback:
rtl_tcp has no positive acknowledgement. When an rtl_tcp source reconnects, the
`tuner.reconnectPolicy` config decides what happens to the other fields. With
`restore` (the default), core re-sends the fields that were accepted through this
API or the relay and counts them in `commandCount`/`lastCommandAt`; a failed
restore sets `lastError` and is retried on the next connection. Relay commands
received while the source is down become desired state and are sent on
reconnect. With `reset`, core discards them and returns tuner state and source
caps to the configured baseline.

Centre and sample rate follow one rule (**assert**): every new connection starts
unproven, and as its first payload arrives the core writes the values it holds,
the last accepted ones (API or relay; never a scanner hop's), else the declared
baseline (config or caps). Accepted values belong to the receiver they were
accepted on: when the connection reaches another receiver (another dongle behind
the same endpoint, or a source candidate) the core holds only the declared values
for it, and an unknown receiver gets no accepted value either; the first
receiver's values come back when it does, while it is among the last 9 receivers
seen on the source (`RECEIVER_TUNING_STASH_MAX`; an older one gets the declared
values like a new one). Until the sdr-host names the unit, two dongles of the same
model are told apart by their header only, which they share: a value accepted on
one may be written to the other in that window, and is set aside as soon as the
sdr-host names another unit. A plain resume onto another receiver writes nothing
but still sets the first receiver's values aside. The declared fallback is off when
`tuner.writeDeclaredTuningOnConnect` is `false`, after a plain resume of a paused
feed (until a restore resume; values accepted after the resume are still written)
and under `reconnectPolicy: reset` (another operator may own the receiver: values
accepted on an earlier connection are discarded, so only a value accepted on the
current connection, which starts at its first payload, is written back, after a
doubt). A restore resume writes the
held values, the declared centre and rate included when nothing is accepted, also
after a plain resume and under `reset`. It writes nothing for them while a tuner
relay client is attached or holds control, while a scanner lease holds the tuner
(the lease holder re-sends its own hop, the rate too), or once this core lost
ownership. It writes again when a doubt leaves either field unproven on the live connection (an
untracked retune, a host-centre mismatch, a pipeline error, a sustained rate
mismatch), when a relay client leaves, or when a scanner lease ends. These frames
report origin `replay`. A write to either field through this API is skipped only
when the live connection already proves that value or a frame of it is still
settling; otherwise it is sent. Source caps follow the values written. A relay
rate the controller rejects never changes source caps.

`proof` says, per field (`frequency`, `sampleRate`), what proves it on the
current connection, from the core's tuning ledger (every tuning frame flushed to
the receiver, at the payload position it left at): `state` is `commanded` (a
frame of the core or a scanner job went out and its network settle passed),
`relay` (a relay client's frame did), `settling` (a frame went out, or still waits
to leave, `reason: "queued"`, and its settle has not passed) or `unverified`;
`writer` (`operator`, `scanner`, `assert`, `relay` or null), `session` (the
connection's number, per source from 1, null between connections) and, when
unverified, a fixed `reason`: the doubt's own (`untracked-retune`,
`host-centre-mismatch`, `pipeline-error`, `rate-truth-mismatch`,
`unledgered-write`, `write-failed`), why nothing is written (`relay-attached`,
`external-control`, `scanner-lease`, `lost-ownership`, or, with nothing accepted to
write, why the declared fallback is off: `plain-resume`, `reset-policy`,
`declared-write-off`) or the ledger's (`no-receipt`, `session-ended`,
`no-writer`, …). A doubt's reason comes first; `blocked` (unverified only) names
why nothing is written back whatever the `reason` (same codes as above, from
`relay-attached` to `declared-write-off`). `lastReceipt` `{ seq, pos, at }` names
the field's last frame flushed on this connection: its ledger number (per source,
increasing), the payload byte position it left at and when (ISO 8601); absent
before the first. `unknownFields`/`declaredOnlyFields` keep saying where a shown
value comes from; `proof` says whether this connection carries it.
`proof.assertFights` (absent before the first) counts the centre and rate frames
the core wrote back because an untracked retune left them unproven, since it
started, with no rate limit: a figure that keeps climbing means a client retunes
the receiver past the core's relay (SDR++ straight on a shared rtlmux) and the
core keeps putting its values back.

`lastChange` says who made the last change and why: `{ actor, reason, at, fields, jobId? }`,
one per source, in memory, absent until the first change since the core started. Clients cannot
set it: `actor` comes from the core's own view of the write. All three lists are in `GET /api/enums`.

| `actor`        | `reason`                                              | Written by                                                                                                                                                                                  |
| -------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `web`          | `rest-command`                                        | A REST write under a browser session                                                                                                                                                        |
| `agent`        | `rest-command`                                        | A REST write under a machine token                                                                                                                                                          |
| `unknown`      | `rest-command`                                        | A REST write on a core without access protection: there is no principal to tell who                                                                                                         |
| `scanner-job`  | `scanner-hop`                                         | A scanner job's tuner lease; `jobId` names the job                                                                                                                                          |
| `restore`      | `scanner-restore`, `tune-restore`, `reconnect-replay` | The core putting tuning back: after a lease (`jobId` when the release knows it), after a temporary tune, or a replay on a reconnect that wrote another value than that command's last frame |
| `config`       | `source-config`                                       | The source's configured tuning, written on connect, when it differs from that command's last frame                                                                                          |
| `decoder-rate` | `decoder-rate`                                        | The decoder rate policy raising the sample rate                                                                                                                                             |
| `relay`        | `relay-command`                                       | An external client through the tuner relay, including a value the controller ignores (the relay forwards it)                                                                                |
| `unknown`      | `unknown`                                             | An untagged write                                                                                                                                                                           |

Writes of one actor, reason and job under a second apart extend `fields`, each field at most once
(a hop writes rate, centre and gain in a row). All the writes of one `POST /tune` merge, however long the
recovery of a rate change parts them. A scanner settle marker (test mode on and off) is no change.

A reconnect does not move the tuner when it writes back what was already there, so it leaves `lastChange`
alone: after a sample-rate change (its 200 included) or a dropout, `lastChange` still names who moved the
tuner, when, and which fields. Only a frame with another value than that command's last one replaces it.

**Configured gain and AGC on connect.** An `rtl_tcp` source may carry
`tuner: { gainMode, gainDb?, agcMode? }` in its config (`sources[].tuner`, also
accepted by `POST /api/sources`): `gainMode` `manual` needs `gainDb` (0 to 50 dB
in 0.1 dB steps), `agc` refuses it; `agcMode` is the RTL2832 digital AGC flag. An
invalid value fails startup with `ConfigValidationError`; on another source type
the key is ignored with one warn at startup. On every new connection, at the
session's first payload and before the restore above, core writes the gain mode,
the gain and the AGC flag (at most 3 commands of 5 bytes, once per connection,
never periodically) under internal control only; each is a `tuner:command-sent`
with origin `config`. A value accepted from this API or the relay in this process
wins for the rest of the process (the restore writes it instead; a held gain or
gain mode also suppresses the other configured gain field, because a gain write
switches the tuner to manual), until a `reset` reconnect discards it; under external control nothing is
written. The configured values are the baseline: the state shows them, but they
stay in `unknownFields` until written on the current connection, and `reset`
returns to them. A failed write is a restore failure (`lastError`, retried on the
next connection). A `config` write is not operator activity: it never preempts a
scanner lease. Without `tuner` every connect writes exactly what it wrote before
the 2026-10-18 core. Through a shared rtlmux every core (re)connect rewrites the configured gain,
overwriting a gain another client (SDR++) set there; a gain set through this API
still wins. After a plain resume of a paused feed no connection writes it until a
restore resume (see [pause and resume](#post-apisourcesidpause-and-post-apisourcesidresume)).

```yaml
sources:
  - id: rtl
    type: rtl_tcp
    host: 127.0.0.1
    port: 1234
    tuner: { gainMode: manual, gainDb: 40.2, agcMode: false }
```

Reconciliation is not readback. After a core-only restart nothing has been
accepted, so nothing is written and caps show the configured baseline, while the
hardware may still be at relay-set values (rtlmux caches client commands and
replays them to rtl_tcp). Through an rtlmux host, test mode and direct sampling
commands are dropped, so those two tuner fields may over-claim.

**`unknownFields`** lists the fields whose value is only a placeholder: nothing
was commanded through this API, no relay client was seen commanding it, and
(for `frequency`/`sampleRate`) neither the tuner config nor the source caps
declare it. A `frequency` or `sampleRate` a relay client set to a value the
controller ignored is also listed until the next accepted value (the relay
forwards the raw command upstream, so the receiver may be there).
**`declaredOnlyFields`** lists `frequency`/`sampleRate` whose value comes
only from that declared baseline: nothing wrote or observed it since the start or
the last reset reconnect. Absent when empty. On a source whose gain was set on the SDR host this reads e.g.
`["gainMode", "gain", "ppm", …]`; render those fields as unknown instead of
"AGC 0.0 dB". A gain mode the relay path infers from a client's gain command
counts as observed (it is not replayed on reconnect). The field values keep
their types for older clients. A reset
reconnect makes them unknown again; the field is absent when everything is known.
After a plain resume of a paused feed `frequency`, `sampleRate`, `gainMode` and `gain` are
listed too, with their last known values ([pause and resume](#post-apisourcesidpause-and-post-apisourcesidresume)).

**`measuredFields`** lists fields of `unknownFields` whose value is measured from the stream
rather than last known: today only `sampleRate`, once a plain resume adopted the rate the
receiver is measured to deliver. It is still unverified (nothing set it); setting a rate removes
it. Absent when empty and from older cores.

**`bandGain`** (`{ tenthsDb, label?, owner }`) is present only while a
[band gain](#per-band-gain-get-and-put-apituner-band-gain) is confirmed on the tuner: the core
wrote it for the current frequency (or found it already there) and the tuner's known gain mode
is manual with exactly that gain. `tenthsDb` is the value written, snapped to the tuner's gain
step (a 40.0 dB entry reads `402` on an R820T); `label` is the entry's; `owner` is `scanner` (a
scanner job's hop) or `user` (your retune with `applyToMyTuning` on). Any later gain, gain mode
or frequency write, a tuner gain index write, a relay client, a control hand-over or the gain
becoming unknown removes it. RTL AGC (`agcMode`), IF gain and tuner IF gain writes set other
gain stages and keep it. Turning `applyToMyTuning` on
adds nothing until your next retune.

```bash
curl http://localhost:9000/api/tuner
```

**Response**:

```json
[
	{
		"sourceId": "rtl-pi",
		"frequency": 144800000,
		"sampleRate": 2400000,
		"gainMode": "agc",
		"gainAdvice": { "state": "none" },
		"gain": 0,
		"ppm": 0,
		"agcMode": true,
		"biasTee": false,
		"directSampling": "off",
		"offsetTuning": false,
		"ifGain": 0,
		"tunerIfGain": null,
		"testMode": false,
		"controlMode": "internal",
		"commandCount": 12,
		"lastCommandAt": "2024-05-21T03:12:01.123Z",
		"unknownFields": ["ppm", "biasTee", "testMode"]
	}
]
```

#### GET /api/tuner/:sourceId

Get tuner state for a single source.

```bash
curl http://localhost:9000/api/tuner/rtl-pi
```

There is no `GET /api/tuner/status`: the path segment is a source id, so a source named
`status` keeps working. For any id that is not a tuner source the answer is 404
`TUNER_SOURCE_NOT_FOUND` with `routes` (`GET /api/tuner`, `GET /api/tuner/:sourceId`,
`GET /api/agent/status`, the routes that carry tuner status) and `sourceIds`, the
configured tuner source ids.

##### Passive gain advice

Both tuner GET routes include `gainAdvice` (absent on older cores).
`{"state":"none"}` means there is no suggestion. It says nothing about whether
the gain is optimal. `too-high` means the sample distribution suggests sustained
clipping. A lower manual gain might help. WaveKit never changes gain in response
and gives no target value. Check the signal you care about before keeping a change.

```json
{
	"state": "too-high",
	"since": "2026-01-02T03:04:05.000Z",
	"durationMs": 120000,
	"sampledComponents": 952317,
	"lowRailPercent": 14.34,
	"highRailPercent": 14.78,
	"shoulderPercent": 25.89,
	"centerPercent": 5.12
}
```

`since` is when the suggestion appeared (UTC). The figures describe the
qualifying interval ending then. Each sampled I or Q byte counts once.
The percentages give the shares at 0 and 255, in the shoulders (16–63 or
192–239) and near the centre (120–135). Each of at least 24 consecutive
five-second intervals spanning at least two minutes must contain at least
32 distinct byte values, ≥12% on each rail, ≤70% on both combined, ≥10% in the
shoulders and ≤10% near the centre. The spread check rejects sparse patterns
such as an unclipped carrier that rounds to both rails.
The suggestion clears after 30 seconds of relief. Short bursts pause that
count. Only 30 consecutive seconds of overload reset it. A tuning write,
control handover, reconnect, tuning doubt or missing data resets the observation.

Only live rtl_tcp unsigned 8-bit IQ under internal control qualifies. The
core must know the manual gain, that digital AGC is off and that the tuner's
advertised table has a lower usable step. If a gain index is also present, it
must agree with the gain rounded to that table. A high noise floor alone is common
on busy bands. Clipping before the converter and short bursts can go undetected.
Few codes alone cannot reliably identify low gain, so there is no low-gain
suggestion.

#### POST /api/tuner/:sourceId/tune

Set the rate, the centre and the gain in one call. The answer comes only when the source can be
used again, so a sample-rate change needs no retry loop. Agents should use this over the separate
routes below.

| Body field      | Sets in `GET /api/tuner` | Value                                                                                     |
| --------------- | ------------------------ | ----------------------------------------------------------------------------------------- |
| `sampleRateHz`  | `sampleRate`             | Integer Hz, 225001-300000 or 900001-3200000                                               |
| `frequencyHz`   | `frequency`              | Integer Hz, 24000000-1900000000                                                           |
| `gainMode`      | `gainMode`               | `manual` or `agc`                                                                         |
| `gain`          | `gain`                   | Integer tenths of a dB, 0-500                                                             |
| `restoreAfterS` |                          | Integer seconds, 1-3600: see [temporary tune](#temporary-tune). Optional                  |
| `preempt`       |                          | `true` takes the tuner from a scanner job: see [below](#tune-and-a-scanner-job). Optional |

At least one setting is required, and an unknown field is a 400 whose `fields` give the body's key list (`only the fields sampleRateHz, frequencyHz, gainMode, gain, restoreAfterS, preempt`). They are written in the order of
the table: the rate first, then the centre, then the gain (for `agc`, the gain and then the mode,
because rtl_tcp `SET_GAIN` switches the tuner to manual). A setting already at the value and proven
is not written again. The same rules as the separate routes apply: it runs in the source's
[command queue](#tuner-commands-during-a-sample-rate-restart), a frequency without a rate takes the
[rate proof](#post-apitunersourceidfrequency) and the decoder rate policy, and a band gain applies
after the centre, where an explicit `gain` overrides it. It refuses external control (409
`TUNER_CONTROL_EXTERNAL`). Unlike the separate routes, it does not take the tuner from a scanner job
unasked: see [tune and a scanner job](#tune-and-a-scanner-job).

**200** is the tuner state plus `usable: true`, `applied` (the settings, as named in `GET /api/enums`
`tuner.tuneSettings`) and `notApplied: []`. It means the source is connected, writable and delivering
IQ on its current connection, after any reconnect restore. As with every tuner route, this is
"written": rtl_tcp has no readback.

**Any failure after the settings were accepted** carries `usable`, `applied`, `notApplied` and
`state`, so a partial tune is never silent:

| Status | `code`                        | Meaning                                                                                                                                                                                                                                                                                                                                                    |
| ------ | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 503    | `TUNER_NOT_USABLE`            | The source was not usable within 18 s (or its feed is paused, which answers at once). `sourceVerdict` says why. `applied` can be non-empty: those settings were written and return with the source. `inFlight: true`: one was being written at the deadline and may still land                                                                             |
| 503    | `TUNER_TUNE_PARTIAL`          | The source is usable but shows other values, as after a `tuner.reconnectPolicy: reset` reconnect discards what was written                                                                                                                                                                                                                                 |
| 409    | `TUNER_TUNE_OVERRIDDEN`       | Another write changed the tuner during or after this tune, and it stands. The tune sends no further frame after it, temporary or not; `applied` says what stands. `state.lastChange` says who. No `Retry-After`: tuning again would overwrite that choice, so decide first                                                                                 |
| 503    | `SOURCE_DISCONNECTED`         | The source dropped during the writes; `applied` stops where it did                                                                                                                                                                                                                                                                                         |
| 409    | `TUNER_CONTROL_EXTERNAL`      | An external client has the tuner                                                                                                                                                                                                                                                                                                                           |
| 409    | `TUNER_LEASE_HELD`            | A scanner job holds the tuner's lease and the body has no `preempt: true`. `jobId` and `jobName` name it, `jobPaused` and `pauseReason` say whether it is paused, and `retryWith` is the body field that goes ahead (`{"preempt": true}`); nothing more was written, and `applied` says what stands. See [tune and a scanner job](#tune-and-a-scanner-job) |
| 409    | `TUNER_TUNE_BUSY`             | One tune per source: another is running, or `restoreAfterS` while a restore is putting tuning back. It is not queued; retry when it answers. A tune without `restoreAfterS` during a restore ends the restore and queues behind it                                                                                                                         |
| 409    | `TUNER_RESTORE_PRIOR_UNKNOWN` | `restoreAfterS` with a setting whose prior value the core does not know (see `unknownFields`): nothing is written. Set it first, or tune without a restore                                                                                                                                                                                                 |
| 404    | `TUNER_SOURCE_NOT_FOUND`      | No tuner for this source                                                                                                                                                                                                                                                                                                                                   |

503 answers carry `Retry-After: 1`. The 18 s is one command (9 s) plus one sample-rate recovery (9 s,
[above](#tuner-commands-during-a-sample-rate-restart)). Waiting for a source that was already
reconnecting and time queued behind other commands use the same 18 s, and no write starts after it.
The wait follows the source's first payload rather than a poll, so the answer comes as soon as the
source is back.

A client that disconnects does not stop a tune: every setting is still applied, the temporary tune
is still armed, and `lastTune` in `GET /api/tuner` (`at`, `usable`, `applied`, `notApplied`, `code`) says
how it ended.

##### Tune and a scanner job

A tune never takes the tuner from a scan silently. While a scanner job holds the tuner's lease, or a
lease cannot be read, the tune answers 409 `TUNER_LEASE_HELD` with `jobId` and `jobName` and writes
nothing. This is checked on arrival, when the tune's turn in the command queue comes, and before each
frame. A lease that arrives between frames stops the tune there: what already went out stands, `applied`
and `notApplied` say which, and with `restoreAfterS` no restore comes (reason `scanner-lease`). To go
ahead, send `preempt: true`, wait for the job to end, or cancel it (`POST /api/scanner/jobs/:id/cancel`).
Pausing a job does not free the tuner: a paused job keeps its lease so that resume carries on at the
same hop. The 409 then says so: `jobPaused: true`, `pauseReason` (for example `operator`), and a
`message` of its own that names the pause and `"preempt": true`, says the job stays paused when
preempted, and names its resume and cancel calls. The separate routes below and the web app do not ask: they preempt as
they always have.

With `preempt: true` and a lease held, the next frame takes the lease (`preempted-operator`), and the
answer carries `preempted`, which `lastTune` repeats. A value already in place is written anyway until
one frame has gone out, so a tune to the job's own hop or gain takes the lease as well. A lease that
arrives during the tune is taken and reported the same way while a setting is left to write; one that
arrives after the last setting's frame follows the tune, and is not taken.

| `preempted` field | Content                                                                                                                                                                                                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `jobId`           | The job                                                                                                                                                                                                                                                                                                                                    |
| `jobName`         | Its name, or `null`                                                                                                                                                                                                                                                                                                                        |
| `job`             | `paused`, or `failed` for a job that was still starting                                                                                                                                                                                                                                                                                    |
| `autoAfterIdleMs` | Its `resume.autoAfterIdleMs`. `null`: **it stays paused until someone calls `POST /api/scanner/jobs/:id/resume`**, however short the look was meant to be. Also `null` for a job already paused with reason `operator` or `resumed-without-retune`, which never resumes by itself, and for a job that failed because it was still starting |
| `waiters`         | Other jobs that lost this tuner, to a job, an operator or the relay, and can take it once it is idle: `{ jobId, jobName, autoAfterIdleMs }`, the soonest first, at most 8. Empty when none can                                                                                                                                             |
| `message`         | All of this in a sentence, with what to do next                                                                                                                                                                                                                                                                                            |

A paused job resumes by its own rules, whatever the tune says: `autoAfterIdleMs` after the last
operator write to this tuner, or later if activity holds it. The default is 60 s, so a job can take the
tuner back during a longer `restoreAfterS`.

With `restoreAfterS` as well, **no restore comes**. The tuning under a lease is the job's hop, and
that is never something to go back to. `restore` is `cancelled` from the start, with reason
`scanner-preempted`, `job` naming the job, an empty `state` and `at` when it would have been due.
Nothing is written at that time: the receiver stays on the tune until the job resumes and retunes, or
someone tunes it. The tuning from before the job does not come back either: an operator write ends the
lease with no restore ([tuner restore](engineering/scanner-rules.md#tuner-restore)), so if you want that tuning, tune to it.

##### Temporary tune

`restoreAfterS` puts the prior rate, centre, gain mode and gain back that long after the tune
finishes (the clock starts after any reconnect). Values it finds unchanged are not written, so
restoring a tune of the centre alone writes one command. A band gain in force before the tune is
reported again when the gain comes back.

The rule is that the user wins. A later write to this tuner by anyone cancels the restore for good,
and nothing overwrites it: another REST write (including one to another field, such as `ppm`, one with
the tune's own value, and one queued right behind the tune), a `PATCH /config` even if its values are
already in place and it sends nothing, a tune without `restoreAfterS`, a relay client or the control
going external, a scanner job, the decoder rate policy outside this tune. A reconnect that replays the
same tuning does not count. A reconnect that leaves other
values (`reset` policy, a plain resume that leaves them unverified) cancels it with reason
`state-changed`.

A restore never preempts anyone, but the tune that armed it can: see [tune and a scanner
job](#tune-and-a-scanner-job). A restore armed with no lease held can still meet one: a job paused
earlier resumes `autoAfterIdleMs` after the last operator write, during a longer `restoreAfterS`. A
scanner job's tuner lease cancels the restore for good (`actor` `scanner-job`, reason `scanner-lease`,
`job` naming the job) whenever the core sees the lease held: on any tuner state change, on a hop, when
the restore comes due, and before each of its writes. The job keeps its lease, and a job that has not
hopped yet is not disturbed. A job that took a lease and gave it back before any of
those moments, with no hop, moved nothing and does not cancel it. A pending restore can show
`pending` while a lease is held until one of those moments comes.

A write that lands while a restore is writing wins too: the restore sends nothing more, and neither
the state nor a reconnect's replay ever shows the value the restore had just sent.

So does a write that lands while the tune itself runs, temporary or not. A relay client, another REST
write or the control going external stops the tune's remaining frames. It answers 409
`TUNER_TUNE_OVERRIDDEN` with no `Retry-After`, and `applied` says what stands. A write that finished
ahead of the tune's turn in the queue is older than the tune and stops nothing.

`restore` in `GET /api/tuner` shows the source's one restore, the pending one or how the last one
ended, until the next temporary tune or the source's removal:

| Field         | Content                                                                                                                                                                                                                                                                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `at`          | ISO time it is or was due                                                                                                                                                                                                                                                                                                                   |
| `status`      | `pending`, `restoring`, `restored`, `cancelled` or `failed`                                                                                                                                                                                                                                                                                 |
| `state`       | What goes back: `sampleRate`, `frequency`, `gainMode`, `gain`. A field the core did not know at the tune is absent                                                                                                                                                                                                                          |
| `cancelledBy` | `{ actor, reason, at, job? }`. `reason` is `tuner-write`, `state-changed`, `external-control` (`actor` `relay`), `cancel-request`, `scanner-lease` (`actor` `scanner-job`) or `scanner-preempted` (the tune took a job's lease, so no restore comes). On the last two, `job` is `{ jobId, jobName }` when the core can name it              |
| `restored`    | The settings back at their prior value; after a cancel or a failure, those that went back before it stopped and stayed                                                                                                                                                                                                                      |
| `failure`     | The error code of a failed restore: `TUNER_NOT_USABLE`, `TUNER_RESTORE_DEADLINE` (usable, but its 18 s ran out, time queued behind other commands included) or the write's own error. It is one attempt and is not retried: no write starts after the 18 s, what did not go back keeps the temporary tuning, and later writes work as usual |

The restore's writes read `actor: restore`, `reason: tune-restore` in `lastChange`.

`DELETE /api/tuner/:sourceId/tune/restore` keeps the temporary tuning (`cancel-request`) and answers the
tuner state; with no restore pending it is 404 `TUNER_RESTORE_NOT_PENDING`.

#### POST /api/tuner/:sourceId/take-back

Takes the receiver's tuning back in one call: writes the held sample rate, then the held centre
(accepted, also before a [plain resume](#post-apisourcesidpause-and-post-apisourcesidresume),
else declared; none declared while `tuner.writeDeclaredTuningOnConnect` is `false`), as operator
writes whatever the ledger proves now, and ends a plain resume's hold (the connection then follows
the restore rules, as after a restore resume; `resumeOutcome` reads `restored`, `operator`). No
body, or `{}`; anything else is 400. Answers the tuner state, its `proof` settling until the
frames' settle passes. 409 `TUNER_TAKE_BACK_BLOCKED` while a scanner job holds the tuner or
another core owns the receiver, 409 `TUNER_CONTROL_EXTERNAL` under external control (an exclusive
relay client), 409 `TUNER_NOTHING_HELD` with no held centre or rate (set the tuning with
[`POST /api/tuner/:sourceId/tune`](#post-apitunersourceidtune) instead); nothing is written then.
A write that fails answers its error and leaves the hold as it was (a rate already written stays
accepted); call it again.

```bash
curl -X POST http://localhost:9000/api/tuner/rtl-local/take-back
```

While a tune is temporary, the core never writes the gain saved before a band
([per-band gain](CORE-REFERENCE.md#per-band-gain), `applyToMyTuning`) to disk. What entering a band
with no saved gain would have saved is held in memory, so that band gain goes on without waiting for
the file. How the tune ends decides what happens to the file:

| The temporary tune                                                                                  | `tuner-band-gain-saved.json`                                                                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Is restored, fails to restore, or is pending at a shutdown, a restart or the source's removal       | Byte-identical. What it held is dropped. A failed restore can leave a band gain on the tuner with nothing saved for it                                                                                                                                |
| Stays (`DELETE`, a later write, a scanner lease, `preempt: true`) and set its own gain or gain mode | The saved gain is removed, as your own gain write removes it. The tune's gain is newer: the old one never comes back over it, also after a restart. A retune into a band saves the current gain in its place                                          |
| Stays, set no gain, and entered a band with no saved gain                                           | The gain from before the tune is saved now, so leaving the band gives it back                                                                                                                                                                         |
| Stays, set no gain, and needed no save                                                              | Byte-identical. The saved gain is still yours: a retune that ends outside the bands writes it and clears it, as any exit from a band does, even if the temporary tune had already left the band. A retune back into a band keeps it for the next exit |

When the restore has run, leaving the band gives your gain back as if the tune had never been.

Your own gain, gain mode or gain index write replaces the saved gain whatever the restore is doing, as
it always does: it is the newest gain, and the saved one must not come back over it.

A new temporary tune during a pending one keeps the original snapshot and takes the new time: the
tuner goes back to where it was before the first. If the new tune writes nothing, the pending restore
keeps its old time.

###### Temporary tune and restart

A pending restore lives in memory. On shutdown it is dropped, a tune or restore still running is
aborted (its client gets a 503 if the connection still stands) and nothing more is written. Removing
or re-adding the source does the same for that source. The core does not save tuning at all, so no temporary value becomes
a saved one, but the receiver keeps what it was last told: after a restart a dongle can still be on
the temporary tuning while the core's state returns to its configured baseline, with the fields in
`declaredOnlyFields` or `unknownFields`. Tune again after a restart if the tuning matters.

#### POST /api/tuner/:sourceId/frequency

Set center frequency.

```bash
curl -X POST http://localhost:9000/api/tuner/rtl-pi/frequency \
  -H "Content-Type: application/json" -d '{"hz":144800000}'
```

**Rate proof (deliberate behaviour change).** In internal control mode, the
first operator frequency command on a connection first writes the sample rate the
core already holds, when that rate is declared only or was not written on the current
connection. `PATCH /api/tuner/:sourceId/config` with a frequency and no sample rate
does the same. The value never changes; the write is a command of origin `rest`, so
labels that need both frequency and rate written on the current connection (since 2026-10-17,
for example `live-audio:transmission` frequencies) turn `commanded` after the first
operator tune instead of staying `unverified`. At most one extra rtl_tcp
command per connection; concurrent requests share one write. Never written when the
rate is unknown (placeholder), under external or relay control, or when the rate is
already written on this connection. A failed rate write fails the request with the
usual tuner error and no frequency write. The scanner's hop rule is unchanged:
both paths write the same value at most once per connection.

#### POST /api/tuner/:sourceId/control-mode

Release control to an external RTL-TCP client, such as SDR++ through the tuner relay
(`external`), or reclaim it (`internal`).

```bash
curl -X POST http://localhost:9000/api/tuner/rtl-pi/control-mode \
  -H "Content-Type: application/json" -d '{"mode":"external"}'
```

#### Additional tuner endpoints

- `POST /api/tuner/:sourceId/gain` — Set manual gain: `{ "gain": 400 }` in tenths of a dB,
  the same name and unit as `gain` in `GET /api/tuner`. `{ "tenthsDb": 400 }` is a deprecated
  alias with the same unit. Send exactly one; both with different values is a 400.
- `POST /api/tuner/:sourceId/gain-mode` — `manual` or `agc`
- `POST /api/tuner/:sourceId/sample-rate` — Set sample rate
- `POST /api/tuner/:sourceId/ppm` — Set PPM correction
- `POST /api/tuner/:sourceId/agc` — RTL2832 AGC toggle
- `POST /api/tuner/:sourceId/bias-tee` — Bias-T power toggle
- `POST /api/tuner/:sourceId/direct-sampling` — `off` / `i` / `q`
- `POST /api/tuner/:sourceId/offset-tuning` — Offset tuning toggle
- `POST /api/tuner/:sourceId/if-gain` — IF gain value
- `POST /api/tuner/:sourceId/tuner-if-gain` — IF stage/gain pair
- `POST /api/tuner/:sourceId/test-mode` — Test mode toggle
- `POST /api/tuner/:sourceId/rtl-xtal` — RTL XTAL frequency
- `POST /api/tuner/:sourceId/tuner-xtal` — Tuner XTAL frequency
- `POST /api/tuner/:sourceId/tuner-gain-index` — Gain index value
- `PATCH /api/tuner/:sourceId/config` — Bulk update, with the field names and units of
  `GET /api/tuner`; any other field is a 400 that lists them. Its `gainMode` and `gain` follow
  the rules of [`POST /api/tuner/:sourceId/tune`](#post-apitunersourceidtune): for `agc` the gain
  goes first, a value in place and proven is not written again, and an unproven one is
  written.

`PATCH /api/tuner/:sourceId/config` with `"gainMode": "agc"` beside `gain` or `tunerGainIndex`
is a 400 naming the conflict: send the gain first, then `"gainMode": "agc"` alone.

A `tunerGainIndex` (PATCH or `POST /api/tuner/:sourceId/tuner-gain-index`) outside the gain
table the receiver's rtl_tcp header advertises is a 400 naming the valid range; rtl_tcp would
ignore it. With no gain table in the header the index is not range-checked.

On R820T and R828D tuners (rtl_tcp header tuner type 5 or 6) a gain, or a tuner gain index
inside the advertised gain table, written in AGC leaves AGC: rtl_tcp `SET_GAIN` and
`SET_TUNER_GAIN_INDEX` select manual gain there, so `gainMode` then reads `manual`, and a later
request for `agc` writes the mode again. On other tuners, or without a header, such a write
lists `gainMode` in `unknownFields` until the mode is written again. An IF gain write never
changes `gainMode`.

Every 400 from these routes names the field that failed, by its schema name, and the fields it
expects, their types and units, for example `Invalid request body at gain; expected {"gain":
integer, gain in tenths of a dB (0-500, e.g. 372 = 37.2 dB)}; ...`. A value the tuner refuses
answers `Invalid tuner value at <field>; expected ...` (for `PATCH …/config`, the `TunerState`
name such as `sampleRate` or `tunerIfGain.stage`), and a body that is not valid JSON answers
`Invalid request body; expected ...`. The message never repeats the value you sent.

#### Per-band gain: GET and PUT /api/tuner-band-gain

A manual gain that suits one band can overload the RTL-SDR front end in another: strong
cellular and ISM emitters next to 868 and 915 MHz raise the whole window at once. The band
gain table gives a gain per frequency range. Scanner hops (every scanner job: discover,
monitor and identify, including each hop's dwell) that tune into a listed range write its gain,
and give your exact gain mode and gain back when they return the tuner: on release, on a later
hop outside the bands, after a core crash through the lease's crash record, and when your own
write or a relay client takes the tuner from the job. Your write puts only the gain back, at
once (unless it set the gain, gain mode or tuner gain index itself); after a relay client, the
gain goes back when control returns, unless the relay client set a gain, gain mode or tuner gain
index meanwhile. While the
tuner's gain or gain mode is unknown (for example right after a core restart, before any gain
write), hops write no band gain, since yours could not be put back. A job's own
`tuner.gainTenthsDb` wins over the table.

Manual tuning (`POST …/frequency`, `PATCH …/config`, the web app, and a dwell you drive
through these routes) does **not** change gain unless `applyToMyTuning` is on. With it on,
tuning into a listed range applies its gain, and tuning out of the bands puts back the gain
mode and gain you had before (kept in `<stateDir>/tuner-band-gain-saved.json`, so a restart
inside a band still restores it). The band gain goes on only after that file is written (a
[temporary tune](#temporary-tune) writes it only if it stays); if
writing it fails or takes over 5 s, your gain stays and the failure is logged. While your gain or
gain mode is unknown (right after a restart, before any gain write), no band gain goes on. Setting a gain, gain mode or tuner gain index
yourself inside a band makes that your gain, also in a `PATCH …/config` whose value equals the
tuner's, while RTL AGC (`agcMode`), IF gain and tuner IF gain writes set other stages and do not. Overlapping retunes of one
source then run one at a time. Relay clients (SDR++) are never touched.

```bash
curl http://localhost:9000/api/tuner-band-gain
curl -X PUT http://localhost:9000/api/tuner-band-gain \
  -H "Content-Type: application/json" \
  -d '{"applyToMyTuning":false,"entries":[{"minHz":863000000,"maxHz":870000000,"gain":297,"label":"868 MHz ISM"}]}'
```

`GET` answers `{ settings: { applyToMyTuning, entries }, provenance, limits }`; `provenance` is
`config` (the YAML `tuner.bandGain` section) or `runtime` (a saved PUT). `PUT` replaces the
whole table and saves it in `<stateDir>/tuner-band-gain.json`; that file then wins over the
YAML until it is deleted (the core logs one line at start when it does). A failed save answers
500 and changes nothing. Rules (400 otherwise):
at most 32 entries; `minHz` < `maxHz`, both whole Hz from 24 000 000 to 1 900 000 000;
ranges are inclusive and must not overlap (so the one containing a frequency is the only
match); `gain` is a whole number of tenths of a dB, 0 to 500, or `"keep"`; `label` is at most 48
printable characters. A gain is snapped to the tuner's nearest gain step when the receiver
advertises its tuner type (see `GET /api/receiver-capabilities`). `"keep"` and frequencies
without an entry leave gain alone. Writes follow the same access rules as every other write
route. Defaults and their reasons are in
[CORE-REFERENCE.md, Per-band gain](CORE-REFERENCE.md#per-band-gain).

### Tuner Relay

#### GET /api/tuner-relay

Get RTL-TCP tuner relay status and connection details.

```bash
curl http://localhost:9000/api/tuner-relay
```

**Response**:

```json
{
	"enabled": true,
	"listening": true,
	"host": "0.0.0.0",
	"port": 1234,
	"sourceId": "rtl-pi",
	"sourceConnected": true,
	"sourceKind": "iq",
	"sourceFormat": "U8_IQ",
	"compatibility": "ok",
	"clientsConnected": 1,
	"controlClientRemote": "192.0.2.50:50522",
	"controlPolicy": "exclusive",
	"bytesSent": 421000000,
	"bytesReceived": 120,
	"lastFrequency": 446524920,
	"lastSampleRate": 2048000,
	"lastCommand": "set-frequency",
	"lastCommandAt": "2024-05-21T03:12:01.123Z",
	"lastCommandValue": 446524920,
	"commandHistoryLimit": 200,
	"commandStats": [
		{
			"id": 1,
			"name": "set-frequency",
			"count": 6,
			"lastValue": 446524920,
			"lastSeenAt": "2024-05-21T03:12:01.123Z"
		}
	],
	"commandHistory": [
		{
			"id": 1,
			"name": "set-frequency",
			"value": 446524920,
			"at": "2024-05-21T03:12:01.123Z",
			"clientId": "client-1",
			"clientRemote": "192.0.2.50:50522"
		}
	]
}
```

### Live Audio

#### GET /api/live-audio/status

Get live demodulator status.

```bash
curl http://localhost:9000/api/live-audio/status
```

**Response**:

```json
{
	"enabled": true,
	"running": true,
	"sourceId": "rtl-pi",
	"sourceConnected": true,
	"sourceIqSampleRate": 2048000,
	"config": {
		"enabled": true,
		"sourceId": "rtl-pi",
		"httpPort": 8081,
		"modulation": "nfm",
		"bandwidth": 12500,
		"squelch": -40,
		"squelchMode": "auto",
		"voiceOnly": true,
		"listenMode": "auto",
		"autoMarginDb": 6,
		"noiseQuietingDb": 6,
		"noiseReduction": "off",
		"lowPass": 0,
		"highPass": 0,
		"gain": 2,
		"deEmphasis": false,
		"deEmphasisTau": 50,
		"audioFormat": "s16le",
		"iqDcBlock": false,
		"offsetHz": 6000
	},
	"effectiveSampleRate": 24975.60975609756,
	"decimationFactor": 82,
	"httpUrl": "http://localhost:8081/stream",
	"wavUrl": "http://localhost:8081/stream.wav",
	"clientCount": 1,
	"bytesStreamed": 1234567,
	"pipelineHealth": "running",
	"pipelineRestarts": 0,
	"channelPowerDbfs": -61.3,
	"squelchOpen": false,
	"toneSquelch": { "state": "off" },
	"autoSquelch": { "state": "waiting" }
}
```

`httpUrl` and `wavUrl` use `http://localhost:<httpPort>` unless an origin is configured: in
protected mode `access.publicOrigins.analogAudio`, in legacy mode `liveDemod.publicOrigin`
(`WAVEKIT_LIVE_DEMOD__PUBLIC_ORIGIN`, a plain `scheme://host[:port]`). Set it when browsers reach
the core from another machine. If the page and stream use different hostnames,
also add the page's exact origin to [`api.cors.origins`](#cors) on the legacy
core. For example, a page at `http://localhost:5173` playing audio directly
from `http://192.0.2.10:8081` needs `http://localhost:5173` in the list.

Fields:

- `effectiveSampleRate` — demodulation and audio sample rate in Hz (source rate /
  `decimationFactor`; usually fractional).
- `wavUrl` — the audio stream behind a streaming WAV header.
- `httpUrl`, `wavUrl` host — with `access.publicOrigins.analogAudio` set
  they use that origin. Otherwise the stored value is
  `http://localhost:<httpPort>/...`; in legacy mode this route rewrites that host
  per response from the request's own `Host` header (an ASCII DNS name, a dotted
  IPv4 address or a bracketed IPv6 address; its port is ignored and `httpPort` is
  kept), and adds `Cache-Control: no-store`. The root policy checks `Host`
  first. `X-Forwarded-*` is never read. Protected mode, the WebSocket
  status events and the stored status are unchanged.
- `pipelineHealth` — `running`, `starting`, `stopped` or `error`. A crashed CSDR
  pipeline restarts automatically with exponential backoff (1 s doubling to 30 s,
  10 consecutive attempts; a run of 30 s resets the count). `pipelineRestarts`
  counts automatic restarts since the last manual start; after the last attempt
  `lastError` says so and `POST /api/live-audio/start` restarts it. While the
  source's feed is paused the pipeline is `stopped`, never restarted, and
  `suspendedReason` reads `source-paused`; resume starts it with the same settings.
- `channelPowerDbfs` — smoothed channel power before demodulation, relative to a
  full-scale IQ sample (present while the pipeline runs). This is the level the
  `squelch` threshold compares against.
- `squelchOpen` — squelch gate state while the pipeline runs. In `auto` mode this is
  still stage 1 (the carrier gate), not whether audio passes; see `autoSquelch`. In
  `open` mode it is the same stage-1 detection as in `auto`, while all audio passes.
- `noiseFloorDbfs`, `thresholdDbfs` — the auto-squelch floor estimate and the
  threshold in effect (the manual `squelch`, or floor + `autoMarginDb` in auto mode).
- `agc` — the effective AGC mode of the chain after the modulation
  default: `off`, `slow` or `fast` (always `off` for `raw`), on every status.
  `config.agc` is present only when it is set. Optional in `@wavekit/api-types`; older cores omit both.
- `toneSquelch` — the tone squelch gate while the pipeline runs: `{ state }`
  with `off` (no tone set), `waiting` (squelch closed or the tone not heard yet: the
  stream carries silence) or `open` (tone heard: audio passes). Absent while stopped
  and from older cores.
- `autoSquelch` — the evidence (stage 2) gate of `auto` squelch while the pipeline
  runs: `{ state, evidence? }` with `state` `off` (not evidence-gated: `manual` or
  `open` mode, `voiceOnly: false`, a configured `toneSquelch`, a modulation other than `nfm`,
  including `am`, or a Rust run without framed audio), `waiting` (no evidence yet: audio is held and the stream carries silence)
  or `open` (latched: audio passes); `evidence` is `voice`, `ctcss` or `dcs` while
  `open`. Optional in `@wavekit/api-types`; absent while stopped and from older cores.
- `autoRoute` — the auto listen route (`GET /auto`), present whenever the live
  audio HTTP server listens: `{ active, protocol?, decoderId?, slot?, since,
httpUrl, wavUrl, clientCount, digitalAvailable, underruns, zeroFilledSamples?,
droppedMs, pendingOverwrittenMs?, analogSupersededMs?, clockRebases, latencyMs, listenMode?, pendingListenMode?, reason? }`. `active` is `analog`, `digital` or `none`;
  `protocol` (when the call reports one), `decoderId` and `slot` (a number or
  `null`) are present only while `active` is `digital`. `since` is the ISO time of
  the last switch. `httpUrl` and `wavUrl` follow the `/stream` URL rules above
  (public origin, legacy `Host` rewrite). `digitalAvailable` is `false` when the
  core routes analog only. `underruns` counts output blocks short of audio, by
  any amount; `zeroFilledSamples` (cumulative, absent from older cores) counts the
  samples those blocks filled with zeros, so the time lost is that divided by 48 000,
  except the wait after a digital call's last frame, which counts only if the call goes on;
  `droppedMs` the audio dropped on overflow, preemption or invalidation (not the
  analog a decoded call takes over, nor decoded voice still waiting for its call to turn
  clear: see [GET /auto](#get-httplocalhost8081auto-and-autowav)),
  `pendingOverwrittenMs` (cumulative, a diagnostic outside `droppedMs`; absent from older
  cores) the decoded voice that waited for its call and was let go by the 2 100 ms pending
  bound, so a non-zero value may mean a call's start was cut (it also grows while decoded
  voice arrives with no call announced, and the bound assumes the decoder's default
  100 ms call-start hold),
  `analogSupersededMs` (cumulative, a diagnostic outside `droppedMs`; absent from older
  cores) the audible unchecked analog (no voice check, no tone squelch) that a decoded call
  took over and let go: the call's own carrier, queued while the call plays,
  `clockRebases` the pacer resets after an event-loop stall, and `latencyMs` the
  selected source's backlog plus one 20 ms block. `listenMode` is the listen mode in
  force on the route: `config.listenMode`, except `analog` while the squelch is `open`,
  and the previous mode while a change waits for the playing transmission to end;
  `pendingListenMode` is present only while such a change waits (at most 1.5 s). `reason` is present only
  when something limits the route: `squelch-open` (the open squelch forces `analog` over a
  configured `auto` or `digital`) or `no-decoder` (`digital` is in force and no digital
  voice decoder covers the tuned channel, so the route plays silence). `no-decoder` is
  reported when every digital voice decoder (configured or a scanner probe) answers that it
  does not cover the channel, or there is none (digital voice disabled included); when
  coverage is not known (the tuner has not settled on the live frequency yet), `reason` is
  absent and the route still plays silence until a decoder that covers the channel delivers
  a call. Optional in
  `@wavekit/api-types`; absent from older cores (`listenMode`, `pendingListenMode` and
  `reason` from cores before Listen).
- `autoSquelch.diagnostics` — DIAGNOSTIC AND UNSTABLE (2026-10-24): only on
  `GET /api/live-audio/status?diagnostics=true` while the evidence gate runs, never on
  level events; it may change or disappear without notice. The gate's current voice
  window: `verdict` (`window-filling`, `non-finite`, `data-like`, `not-quiet`,
  `low-syllabic`, then `voice-median`, `voice-runs` or `low-audio` when neither voice
  path passes, or `latched`, in the judge's order), `path` while latched (`median`,
  `runs` or `tone`), `syllableRuns` (syllable runs in the last 2 s, A15), `frames`
  (0-20), the window medians `audioDb`, `syllabic` and `cluster` (null when empty),
  `quietBlocks` and `notedBlocks` (10 ms blocks in the quiet window), `windowResets`
  (carrier-onset resets this episode), `audioMs` and `deviationHz` (the voice meter's
  reference), and `ste: true` after a squelch-tail-elimination tone ended the over.
  Computed per request.
- `config.squelchMode`, `config.voiceOnly`, `config.listenMode`, `config.autoMarginDb`
  and `config.noiseQuietingDb` are always present in config and status responses, and in
  the WebSocket `live-audio:status` and `live-audio:config` payloads (the same values), with
  their defaults (`auto`, `true`, `auto`, 6 and 6) when not set. `config.squelchMode` is
  `auto`, `manual` or `open`, never `noise` (see below). `config.toneSquelch` is present
  only when it is set.

Configuration notes:

- `squelchMode` — `auto` (default), `manual` (`squelch` is the threshold) or `open`
  (everything plays). Migration (2026-11-15): `manual` with `squelch: 0` (the former
  "squelch off") is accepted and stored and reported as `open`, unless a `toneSquelch`
  (`ctcss` or `dcs`) is set: `manual` at 0 with a tone is a tone-only squelch (the tone
  alone decides) and stays `manual`, and a later request that sets `toneSquelch` to
  `none` on it stores `open`; `noise` is deprecated,
  still accepted on input with its old modulation rule, and stored and reported as
  `auto` with `voiceOnly: false`, even when the same request sends `voiceOnly: true`.
  A loaded config file is migrated the same way at startup. What changes for a former
  "squelch off" user (`manual` at 0, no tone): the channel is now `open`, which also forces
  the auto route to analog (`autoRoute.reason: "squelch-open"`), so `/auto` on a DMR or
  other digital voice channel plays the raw carrier instead of the decoded call until the
  squelch is set back to `auto` or `manual`; and on the csdr engine stage 1 keeps detecting,
  so they now get `live-audio:transmission` events and Activity rows where "squelch off"
  gave none, on every modulation, including SSB and CW, where the floor plus margin may
  open and close often on fading or keying (chatter). To choose `manual`, send
  `squelchMode: "manual"` and a non-zero `squelch` (or a tone) in the same request:
  `manual` at 0 without a tone is stored as `open`, and a `squelch` level sent alone while the mode is `open` keeps
  it `open` (the level is stored for a later `manual`). `open` plays every block raw: no stage-1 replacement of closed IQ, no
  stage 2 and no tone squelch gate (a configured `toneSquelch` is kept for the return
  to `auto` or `manual`), so noise, pagers and data are heard. Stage 1 still detects at
  the `auto` threshold (the same floor, margin and FM quieting assist), so
  `squelchOpen`, `thresholdDbfs`, `live-audio:transmission` events and Activity rows
  continue as in `auto`; on csdr a switch between `auto` and `open` keeps the floor
  estimate and does not end an open transmission. On the Rust engine (`engine: "rust"`) `open`
  plays ungated until the engine gets a detect-only stage: it maps to the engine's `off`
  squelch, as `manual` at 0 did, so everything plays, `squelchOpen` stays `true` for the
  whole run (a switch to `open` opens a closed gate at once), and no
  `live-audio:transmission` events, Activity rows or scanner operator activity come from
  it; a switch between `auto` and `open` there ends an open transmission with
  `closeReason: "config"`, since detection stops or starts. `auto`
  stage 1 is an estimate of the channel-power floor plus `autoMarginDb`, 0–40 dB,
  default 6, and delimits transmissions. On `nfm` on the csdr engine, with
  `voiceOnly` on (the default),
  `auto` adds stage 2, an evidence gate: audio passes only once the over carries voice, or on `nfm` a CTCSS
  or DCS tone heard for at least 750 ms; until then it is held in a pre-roll of up
  to 1.5 s and played when the gate latches. During an over the stream can run up
  to 1.5 s behind; it catches up by dropping the silence after the over. An over
  shorter than about one second with no tone is not heard. Once latched, audio passes
  only while the carrier is FM-quieted (plus 10 ms and a 10 ms fade for the demodulator's
  drain), or on a tone latch while the tone is still heard: the noise after an unkey is
  muted at once (amendment A16, 2026-10-24). A 55 Hz squelch-tail-elimination tone at the
  end of an over mutes from its onset and ends the latch (amendment A17). `manual` and `noise`
  keep "any carrier opens the gate"; a configured `toneSquelch` is unchanged (it
  replaces stage 2); other modulations, including `am` (amendment A8, 2026-10-23),
  keep stage 1 alone, with `autoSquelch` state `off`. On the Rust engine
  (opt-in with `engine: "rust"`; csdr is the default), `auto` on `nfm` runs the same evidence gate and pre-roll when
  the demodulator carries its stage-1 gate state in-band (framed audio, amendment
  A18, 2026-10-25), so `autoSquelch` reports `waiting` / `open` as on csdr. A Rust
  binary without framing, or a run whose framing failed safe, keeps stage 1 alone
  with `autoSquelch` state `off` (amendment A12, 2026-10-23); a fallback to csdr
  starts the evidence gate fresh. The stage 1
  floor is a constant-memory running lower envelope: falls are immediate; rises
  are limited to 1 dB/s while closed and 0.4 dB/s while open, measured in 10 ms
  stream-time blocks. With margin 6 dB, a sustained 20 dB noise step closes within
  60 s, while a signal 20 dB above a stable floor stays open for at least 20 s.
  Long continuous signals can eventually enter the floor estimate. Pipeline
  rebuilds, source capability changes (including retained-pipeline retunes), and
  mode changes reset the estimate. After a retained-pipeline retune
  the first block seeds the floor at the lower of the previous floor and its own
  power, so a carrier already on the new frequency does not become its own
  floor; a retune onto a noisier band then opens on noise until the open rise
  (0.4 dB/s) catches up, about 15 s for a 10 dB step with margin 6 dB. Cold
  starts, rebuilds and mode changes seed from the first block alone. This is not
  calibrated noise measurement.
  Since 2026-10-17, `nfm` and `wfm` only: a block whose FM quieting is at least the noise-squelch
  default (6 dB, a carrier is present) never seeds the floor and never raises it
  (falls still apply); until the first unquieted block seeds the floor, the gate
  follows the quieting decision, as in `noise` mode, so a strong carrier already
  present at start or after a retune opens stage 1 at once instead of becoming the
  floor (on `nfm` on csdr listeners still need stage 2 evidence to hear it).
  `am`, `usb`, `lsb`, `dsb`, `cw`, `raw` and the manual and noise modes are unchanged.
- `voiceOnly` — the voice check (stage 2 above) under `auto` on `nfm`; default `true`.
  `false` keeps stage 1 alone, as on AM: every carrier the floor gate passes plays at
  once, including carriers, data and digital buzz. Only `false` turns it off. It governs
  live audio only (`/stream` and the analog side of `/auto`); the scanner's recordings
  run their own speech check and ignore it. Applies without a restart. A request that
  sets `squelchMode: "auto"` without a `voiceOnly` key turns the voice check back on
  (`voiceOnly: true`), so a client that once sent the deprecated `noise` gets it back by
  choosing Auto; a request that sends `voiceOnly` keeps the value sent, and a request
  without `squelchMode` keeps the stored `voiceOnly`. Clients that want Auto with Voice
  only off send `voiceOnly: false` together with `squelchMode: "auto"`.
- `listenMode` — what `/auto` plays, a core setting shared by every client: `auto`
  (default: analog while the squelch passes it, decoded voice while a clear call is on the
  tuned channel), `analog` (demodulated audio only, decoded voice never plays) or `digital`
  (decoded voice only, silence otherwise, never analog; with no digital voice decoder on
  the tuned channel `/auto` is silent and `autoRoute.reason` is `no-decoder`). The `open`
  squelch forces `analog` whatever `listenMode` says (`autoRoute.reason: "squelch-open"`).
  Applies without a restart and without reconnecting `/auto`. A change that keeps the
  playing transmission's source applies at once (`auto` always; `analog`, including the
  `open` squelch, during an analog over; `digital` during a decoded call). A change that
  would switch away from it waits for that transmission to end
  (`autoRoute.pendingListenMode`), so one transmission is heard from one source, but never
  longer than 1.5 s: a continuous carrier (an open squelch, a stuck manual line) cannot hold
  it, and at 1.5 s it applies mid-over. `digital` set during an analog over waits until the
  analog audio stops (at most 1.5 s); coming from `auto`, a clear call meanwhile is still queued and played
  as `auto` would (it preempts the analog after the bound, or takes it over, see
  [GET /auto](#get-httplocalhost8081auto-and-autowav)); coming from `analog` (or an open
  squelch closed under `digital`), decoded calls are not played or buffered meanwhile.
  `analog` set during a decoded call lets the call finish, up to the same 1.5 s. Made while
  nothing plays, a change applies at once (an analog over already in progress is then heard
  from that point).
- `squelchMode: "noise"` (NFM and WFM only, deprecated) — no longer stored: input is
  stored as `auto` with `voiceOnly: false` (above), whatever `voiceOnly` the request
  sends with it. The FM quieting squelch it used to
  select is described here for older cores. Per
  10 ms block it measures the high-frequency noise of the FM discriminator output
  (above voice: a high-pass at 0.6 of the channel's audio Nyquist) and compares it
  with the noise-only reference of the same chain. The gate opens on a block at
  least `noiseQuietingDb` below the reference, stays open within 2 dB of that and
  closes 250 ms after the last such block, like the power squelch. The reference
  needs no calibration and is not stored: the metric does not depend on the signal
  scale, so it depends only on the channel filter cutoff relative to the channel
  rate. It is a table entry computed once per cutoff by a deterministic
  fixed-seed simulation (65 536 Gaussian noise samples through the channel filter,
  about 10 ms of CPU, cached for the process), not a closed-form value. A block
  with a non-finite sample, or with fewer than half usable samples, counts as
  noise, so NaN or silent IQ never opens the gate. `squelch` and `autoMarginDb` are
  kept but do not gate in noise mode; `thresholdDbfs` reports the configured
  `squelch`. Config validation and PATCH answer 400 for `noise` with any other
  modulation, and for a PATCH that changes the modulation of a `noise` config to a
  non-FM one. Measured on synthetic channels only: noise alone never opened the
  gate in 10 minutes, and a carrier at 12 dB carrier-to-noise ratio opens it within
  50 ms. At 12 dB the median quieting is about 6.9 dB, close to the default, so a
  lower default may follow the real-RF acceptance. CPU about 8 ns per channel IQ
  sample on the Mac (budget 50 ns).
- `noiseQuietingDb` — the noise squelch threshold, 1–30 dB (default 6); used
  in `noise` mode only.
- `toneSquelch` (NFM only) — a CTCSS or DCS tone squelch gate, in the
  saved-frequency tone shape: `{ "kind": "none" }`,
  `{ "kind": "ctcss", "frequencyTenthsHz": 885 }` or
  `{ "kind": "dcs", "code": "023", "polarity": "normal" }`. Absent or `none` means
  no tone gate. A CTCSS value must be one of the 50 standard tones (in tenths of a
  Hz) and a DCS code one of the standard codes; other values, and a tone with any
  modulation other than `nfm`, answer 400. With a tone set, the audio sent to
  stream clients is muted (zero samples, stream timing kept) until the squelch is
  open and the tone is heard: for CTCSS the 50-tone detector picks the configured
  tone in 2 consecutive 500 ms analysis blocks (250 ms hop; first open after about
  750 ms of open squelch); for DCS the configured code, or its inverted twin (the
  same bit stream), is decoded in 2 consecutive words. The gate closes after 2
  analysis blocks without the tone (CTCSS) or 2 word periods without a matching
  word (DCS), and at once when the squelch closes. In synthetic tests it opens
  within 1.0 s for CTCSS and DCS and never opens on a tone one standard step away
  or on the DCS-free corpora. The gate mutes audio only: `live-audio:transmission`
  events, Activity rows, tone results (`tone.ctcssHz`, `tone.dcs`) and level events
  are unchanged, so other users' transmissions on the channel are still recorded.
  CPU about 4 ms per second of audio for CTCSS and 1 ms for DCS on the Mac
  (budget 5 ms). The saved-frequency store does not apply its tones itself
  (operator data `capabilities.toneSquelch` stays `false`): a client sets
  `toneSquelch` here.
- `squelch` — dBFS threshold on `channelPowerDbfs`; `0` disables it (with `manual`
  it is stored as `squelchMode: "open"`; the value is kept in `open`). The gate opens
  at the threshold, stays open within 2 dB below it and closes 250 ms after the
  level drops further. While closed the stream carries silence at the nominal rate.
  Noise tail: with a threshold just above the channel noise, the 2 dB band
  below it used to reach into the noise, so noise blocks kept the gate open for a
  random time after the carrier stopped (measured about 0.26 s to over 1.6 s in a
  synthetic pipeline, the "~0.75 s noise tail"). Now a block inside that band that
  is also less than 2 dB above the channel's noise floor estimate (the same lower
  envelope as auto mode, kept in manual mode too) no longer keeps the gate open.
  The floor used by this rule is the one measured while the gate was closed: it
  is frozen while the gate is open and follows the estimate again after it closes,
  so a long transmission is never judged against its own carrier level. Auto mode
  at a margin of 4 dB or more behaves exactly as before; below 4 dB the band lies
  in the noise, so a fade into it no longer holds the gate.
  In the same test the unmuted audio after carrier loss is now about 260 ms for
  every seed, within the bound of the 250 ms hang, one 10 ms block and the
  modelled csdr release batch (41 ms at 25 kHz); auto mode at its defaults was
  already there and is unchanged. Threshold, hysteresis,
  hang and the auto floor are unchanged; without a floor estimate the gate behaves
  as before. A carrier that fades to within 2 dB of the floor for longer than the
  hang can now close and reopen the transmission, because such blocks cannot be
  told from noise. Real-RF acceptance of the tail (and of the csdr back-chain
  delay) is open.
- `gain` — audio gain after demodulation (default 2, formerly 10; for FM, ±5 kHz
  deviation at 0.8 full scale at a 25 kHz demod rate). Modes without AGC follow the
  gain directly: `raw` is about 5× (14 dB) quieter than before unless `gain` is set
  explicitly. AM/SSB use an AGC whose reference dropped from 0.8 to 0.4, so with the
  default gain they peak around 0.8 instead of hard-clipping.
- `agc` (`liveDemod.agc`) — post-demodulation AGC: `off`, `slow` or `fast`.
  Absent keeps the per-modulation behaviour unchanged (AM, CW, DSB, USB and LSB
  `fast`; NFM, WFM and `raw` none), with the same chain as before the 2026-10-16 core. An explicit
  mode applies to every modulation except `raw`, which never gets AGC: `off`
  removes the AGC stage from AM/SSB, and `slow` or `fast` adds one to NFM/WFM after
  de-emphasis. The stage is one `csdr agc` process at the audio rate. Support for
  `-p slow` by the image's pinned csdr is not yet verified by an image smoke test.
- `offsetHz` — channel offset from the tuned centre (default 0). A carrier at
  centre + `offsetHz` is shifted to DC before the channel filter, so the receiver's
  DC spike can be kept out of the channel by tuning a few kHz off the carrier.
  Values that put the channel outside the capture are rejected with 400.
- `iqDcBlock` — deprecated and ignored (it corrupted interleaved I/Q).
- Retuning the centre frequency does not restart the pipeline; a sample-rate or
  IQ-format change does, and disconnects stream clients so they reconnect with the
  new rate.

#### GET http://localhost:8081/stream and /stream.wav

The audio itself is served by the live demodulator's own HTTP server
(`config.httpPort`), not the API port. Mono, little-endian.

- `/stream` — raw PCM, `Content-Type: application/octet-stream`.
- `/stream.wav` — `Content-Type: audio/wav`: a 44-byte WAV header (PCM 16-bit for
  `s16le`, IEEE float 32-bit for `f32le`, sample rate rounded to an integer, RIFF
  and data sizes `0xFFFFFFFF`) followed by the same audio.

Both send:

| Header           | Example             | Meaning                              |
| ---------------- | ------------------- | ------------------------------------ |
| `X-Audio-Format` | `s16le`             | `s16le` or `f32le`                   |
| `X-Sample-Rate`  | `24975.60975609756` | exact rate in Hz (may be fractional) |
| `X-Channels`     | `1`                 | always mono                          |

When the rate or format changes (sample-rate change, `audioFormat` change) the
server ends existing streams; reconnect to get the new parameters. A client that
falls behind keeps at most about one second of queued audio (the oldest audio is
dropped); a client that accepts nothing for 30 s is disconnected.

#### GET http://localhost:8081/auto and /auto.wav

One stream that plays whatever is on the tuned channel: the analog audio while the
squelch that governs `/stream` lets it through (exactly the `/stream` samples,
resampled), decoded digital voice while a digital voice decoder covering the tuned
channel produces voice (never an encrypted call), and exact silence otherwise. One
source plays at a time; digital wins over analog after the analog over releases
(300 ms), or after at most 1.5 s. When the analog playing passed no check of its content
(`voiceOnly: false`, a `manual` squelch, a modulation without the voice check, and no tone
squelch), a clear call takes it over as soon as its 200 ms start buffer is ready: that analog
is the call's own carrier, so it (buzz) plays from the call's start until the decoder reports
the clear call with 200 ms of its voice queued, then only the decoded call, with no buzz after
it; the analog let go is not counted in `droppedMs` (its audible part is reported in
`autoRoute.analogSupersededMs`). Decoded voice that arrives
before its call is active and explicitly clear (the decoder has not yet reported the call)
waits, up to 2 100 ms per decoder, and plays first, in order, when the call turns clear; it is
let go (not counted) if the call ends encrypted or still unresolved, or if the decoder stops
covering the tuned channel. `/auto` starts decoded voice when the call is known clear. dsd-fme
often reports a call before its encryption is known (in direct mode about a second after its
first voice, known clear up to about 0.7 s later, once a link control decodes); the digital
voice service never hands `/auto` the voice of that span (it is muted), so `/auto` plays the
voice from before the report, then the call live, and loses the span in between, while the
`/stream` hold releases the whole head late. Behind a repeater the call is usually reported
known clear at once and its head plays whole. The bound covers the oldest voice `/auto` keeps:
up to 1 694 ms from a call's first voice line to its known-clear report on recorded dsd-fme
output, plus one line clump (340 ms: voice can arrive ahead of its printed line) and a 60 ms
burst of margin, rounded up to a 20 ms frame; it assumes the decoder's default 100 ms
call-start hold. Voice older than that is let go silently, oldest first, and counted in
`autoRoute.pendingOverwrittenMs` (not in `droppedMs`). The wait also delays the call: decoded
voice starts when the call is known clear, up to about 1.7 s after its first voice line in
direct mode and about 1.1 s behind a repeater, and with `voiceOnly: false` the carrier plays
raw until then. A clear call whose
encryption later turns unknown has its queued voice dropped (counted in `droppedMs`). Voice the decoder hands over
after a call ends never becomes the next call's start: after an encrypted or unresolved end
none is kept until the decoder reports its next call, and after a clear end none for 120 ms
(two 60 ms bursts: that over's late voice). Known limit: with `voiceOnly: false`, once a call
has taken analog over, the analog queued while the call plays is treated as the call's carrier
and let go, so an analog over that starts during or just after a DMR call on the same channel
can lose up to the rest of that call's length (not counted in `droppedMs`). That is `listenMode: auto`; `analog` plays the
analog audio only and `digital` the decoded voice only (silence otherwise), and the
`open` squelch always plays analog (see `listenMode` under
[GET /api/live-audio/status](#get-apilive-audiostatus)).

- Always 48 000 Hz, `s16le`, mono (`X-Audio-Format: s16le`, `X-Sample-Rate: 48000`,
  `X-Channels: 1`); `/auto.wav` adds the streaming WAV header.
- Clients stay connected across pipeline restarts, retunes, modulation, squelch
  and source rate changes; only the stall timeout, a server stop or shutdown
  closes them. The per-client queue bound and the 30 s stall disconnect of
  `/stream` apply.
- Delivery is paced in 20 ms blocks, but a late pacer catches up in one tick, so a
  reader can receive up to 500 ms of audio (48 000 bytes) at once. A jitter buffer
  smaller than 500 ms can overflow on that burst; size for it or expect to discard.
- Above 500 ms the pacer stops catching up: it sends those 500 ms, skips the rest of
  the time and counts one `autoRoute.clockRebases`. The audio it did not send stays
  queued, up to 3 s, so latency rises and a reader that keeps a short buffer can
  discard back to its target (the web app's does).
- Catch-up does not recover audio lost to IQ congestion inside the core. Audio that
  never reached the route becomes zeros at full rate: the byte rate looks perfect
  and the listener hears holes. `autoRoute.zeroFilledSamples` counts them and
  `autoRoute.underruns` the 20 ms blocks they fell in.
  The root cause is core load.
- Same server, access rules, stream leases and CORS as `/stream` (below).
- Status: `autoRoute` on [GET /api/live-audio/status](#get-apilive-audiostatus) and
  on `live-audio:level`.

Both audio servers use the same [Host and Origin rules](#cors) as REST.
This covers live audio (`/stream`, `/stream.wav`, `/auto`, `/auto.wav`) and digital
voice (including `/decoders/<id>/stream[.wav]`). In legacy mode a player may omit
`Origin`. For an accepted page the server echoes its origin without credentials,
including on 404 and 503 responses. A preflight on a stream path returns 204,
allows `GET, OPTIONS` and the `Range` header, and sets `Access-Control-Max-Age: 600`.
Protected mode uses its own allowed origins and credentials.

```bash
# Self-describing: no format flags
ffplay -nodisp -autoexit http://localhost:8081/stream.wav

# Low latency: ffplay's default probing and buffering add several seconds
# (measured 2026-10-09: ~5 s with the defaults above, ~2 s end to end with these flags)
ffplay -nodisp -fflags nobuffer -flags low_delay -probesize 32 -analyzeduration 0 \
  http://localhost:8081/stream.wav

# Raw: read X-Sample-Rate first, round it for ffplay
curl -sI http://localhost:8081/stream | grep -i x-sample-rate
ffplay -nodisp -autoexit -f s16le -ar 24976 -ch_layout mono http://localhost:8081/stream
```

#### POST /api/live-audio/start

Start live demodulation. If the stream server is already up but the pipeline has
died (for example after the automatic restarts gave up), this restarts the pipeline.

```bash
curl -X POST http://localhost:9000/api/live-audio/start
```

**Response**:

```json
{ "success": true }
```

#### POST /api/live-audio/stop

Stop live demodulation.

```bash
curl -X POST http://localhost:9000/api/live-audio/stop
```

**Response**:

```json
{ "success": true }
```

#### PATCH /api/live-audio/config

Update live demodulator configuration. DSP changes restart the pipeline; `squelch`,
`squelchMode`, `voiceOnly`, `listenMode`, `autoMarginDb`, `noiseQuietingDb` and `toneSquelch` changes apply immediately without a restart; an `httpPort` change moves the stream
server (connected clients are disconnected). Invalid values (for example an
`offsetHz` outside the capture) return 400 and leave the running pipeline untouched.
The 400 body is `{ "error": "Bad Request", "code", "message" }`: `code` is
`VALIDATION_ERROR` for a value the configuration schema refuses and
`CHANNEL_OFFSET_OUT_OF_RANGE` for an offset outside the capture. The submitted
value is never echoed. With access configured, `message` is `Request failed`, as for
the other protected errors.

**Continuity.** Stream clients are disconnected only when the stream's sample
rate or sample format changes (or `httpPort` moves). A restart that keeps the format
(a DSP change, a source caps change) keeps every client attached
and sends silence in the stream format, in 20 ms chunks, until the new pipeline's
first audio, for at most 5 000 ms per restart; it stops at the first real audio, a
stop or a failure (no silence during the backoff before a failure restart). The silence never reaches tone detection, transmissions or
recordings. An `offsetHz`-only change (click-to-tune inside the capture) does not
restart the pipeline: a new front stage starts with the new offset next to the old
one, the squelch input switches to it at a whole complex sample once it produces
channel IQ, and the old front stops (make-before-break); the back stage and the
clients are kept. If the new front fails or produces nothing within 2 000 ms, the
change falls back to a full restart with silence fill. Players therefore no longer
see their buffer run dry ("Connecting…") on click-to-tune.

`agc` takes `off`, `slow`, `fast` or `null`; `null` deletes the key and returns to
the per-modulation default. Setting, changing or deleting the key is a DSP change
even when the effective mode stays the same: the pipeline restarts and an open
`live-audio:transmission` closes with `closeReason: "config"`.

```bash
curl -X PATCH http://localhost:9000/api/live-audio/config \
  -H "Content-Type: application/json" \
  -d '{
    "offsetHz": 6000,
    "squelch": -40
  }'
```

**Response**:

Returns the updated status (same schema as `/api/live-audio/status`).

#### GET /api/live-audio/presets

Get recommended presets per modulation.

```bash
curl http://localhost:9000/api/live-audio/presets
```

**Response**:

```json
{
	"nfm": { "bandwidth": 12500, "deEmphasis": false },
	"wfm": { "bandwidth": 150000, "deEmphasis": true, "deEmphasisTau": 50 },
	"am": { "bandwidth": 10000, "deEmphasis": false },
	"usb": { "bandwidth": 2400, "deEmphasis": false },
	"lsb": { "bandwidth": 2400, "deEmphasis": false },
	"dsb": { "bandwidth": 6000, "deEmphasis": false },
	"cw": { "bandwidth": 500, "deEmphasis": false },
	"raw": { "bandwidth": 0, "deEmphasis": false }
}
```

### Decoders

[List decoders](#get-apidecoders) · [Check band suspension](#band-check-and-band-suspension) ·
[Preview a rate](#get-apidecodersrate-preview) · [Check health](#get-apidecodershealth) ·
[Start](#post-apidecodersidstart) · [Stop](#post-apidecodersidstop) ·
[Restart](#post-apidecodersidrestart) · [Change settings](#patch-apidecodersid)

#### GET /api/decoders

List all decoders and their status.

```bash
curl http://localhost:9000/api/decoders
```

**Response**:

```json
[
	{
		"id": "dsd-main",
		"type": "dsd-fme",
		"enabled": true,
		"running": true,
		"health": "running",
		"pid": 1234,
		"uptime": 3590,
		"sourceId": "rtl-pi",
		"stats": {
			"bytesIn": 423000000,
			"eventsOut": 847,
			"errors": 2
		},
		"restartCount": 0,
		"version": "2.0.0",
		"idleTimeoutMs": 30000,
		"targetFrequenciesHz": [446525000],
		"lastError": {
			"kind": "exit",
			"message": "Process exited unexpectedly (code 1)",
			"at": "2026-10-08T12:00:00.000Z"
		}
	},
	{
		"id": "readsb",
		"type": "readsb",
		"enabled": true,
		"running": true,
		"health": "running",
		"pid": 1235,
		"uptime": 3585,
		"stats": {
			"bytesIn": 0,
			"eventsOut": 12847,
			"errors": 0
		},
		"restartCount": 0,
		"version": "3.14.1"
	}
]
```

**Optional status fields** (additive; also present on `/api/decoders/:id`, the
start/stop/restart `decoder` bodies, `/api/status` decoder entries and the
`decoder:status` WebSocket event):

| Field                 | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `rateHistory`         | Messages per minute for the last 15 minutes, oldest first, including the current partial minute; empty minutes are 0. Kept across the instance's own process restarts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `sourceId`            | WaveKit source the decoder reads: the live assignment while wired, otherwise the configured `sourceId`. Absent for external-input decoders (they own their device) and for unwired decoders relying on the default source.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `deviceSerial`        | Configured device serial of an external-input decoder (`caps.input: "external"`). Never inferred; absent when not configured and always absent for stdin decoders (their serial options are ignored in stdin mode).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `targetFrequenciesHz` | Frequencies in Hz targeted by current placements: channel frequencies (including configured VFO raw fallbacks), or the capture centre for centre reach. Parent status includes worker channels, without duplicates. Configured narrowband decoders without an explicit frequency follow the settled source VFO, or capture centre if none exists. Raw wideband and unplaced decoders retain declared config targets: top-level `frequencies`, else `options.frequencies`, else `options.frequency`. Optional when no target is known; check placement `running` and suspension fields for whether decoding is active.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `placements`          | Where the decoder runs: one entry per placement, the first `primary`, with `sourceId`, `channelHz`, `channelWidthHz`, `reach`, `origin` (`configured`, `band`, `vfo`, `bandplan`, `fallback`, or `activity` for a multimon-ng or dsd-fme channel chosen by channel activity), `running`, `costCores`, `eventsOut` and `lastEventAt` (the outputs this placement's own worker published and its last one, ISO-8601 or null; since 2026-11-23), and `suspension` or `efficiencyDetail` when it waits. A decoder with placement workers reports their totals at the top level: `stats` and `rateHistory` sum its own and every worker's, `lastOutputAt` is the newest of its own and every worker's output, and an `idle` decoder reads `running` while a running worker produced output within the idle timeout (`health.idleTimeout`, 30 s by default; a `faulted` or `restarting` decoder keeps its own health). A worker's health change publishes the decoder's `decoder:status` again. Placements of multimon-ng and dsd-fme channels ranked by activity add `activity`: `ranking` (`activity`, or `nearest` while the ranking is unavailable) and, when ranked, `state` (`hot`, `warm`, `cold`), `score` (at least 0, three decimals), `live` and `reasons` (at most `live-energy`, `track`, `occupancy`, `decoded`, `trial-success`, `trial-backoff`, and for dsd-fme `digital-memory`, `analog-voice`, `no-sync`). |
| `hostBusy`            | Present while the decoder's source drops samples for host or process starvation (other branches, live audio included, congested within 10 s, event-loop lag, or host CPU at the guard) and that loss reached the decoder (a drop on a branch one of its running placements reads, or loss charged to the whole source), and for 60 s after the last such loss; never on a decoder that is not running: `congestedBranches` (distinct branches that dropped) and `loopLagP99Ms` (latest event-loop delay p99, or null). No decoder is the cause. `efficiency.cause` (`host` or `decoder`) says whose loss stopped a decoder refused for `drops`, `cpu` or `late-drops`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `lastError`           | `{ kind, message, at }` for the most recent failure. `kind: "error"` = emitted error or failed (re)start; `kind: "exit"` = process exited without being asked to stop. `message` ≤ 512 chars (truncated with `…`), `at` is ISO-8601. An `"error"` recorded during a run is kept rather than replaced by the generic exit that ends that run. Retained across automatic restarts; cleared only by an explicit start/restart, the same moment `restartCount` resets to 0.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `idleTimeoutMs`       | Milliseconds without output before `health` becomes `"idle"`: the configured `health.idleTimeout` (default 30000).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `nextRestartAt`       | ISO-8601 time of the scheduled automatic restart. Present only while one is pending (`health` is `"restarting"`, or `"faulted"` during a crash loop that is still retrying).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `owner`               | `"config"` or `"scanner"`: who created the instance. Scanner probes are `"scanner"`; their start/stop/restart and band routes answer 409 `DECODER_OWNED_BY_SCANNER`. Sent by current cores.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `scannerJobId`        | The scanner job that owns a probe; present only with `owner: "scanner"`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `optionIssues`        | Report only: problems with the instance's `options` found when it was created (config, API create and scanner probes), `[{ path, code, message }]` with `code` `unknown-key`, `invalid-value` or `truncated`. `[]` when valid; absent for a type without an option schema. At most 32 entries (the 32nd is a `truncated` entry counting the rest); `path` and `message` ≤ 256 UTF-16 code units; messages never echo option values. The decoder is created and started exactly as before (`DECODER_OPTIONS_ENFORCE` is false); one warn log per decoder lists the issue paths.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `ephemeral`           | `true` for runtime-only instances (scanner probes: not in config, never persisted, announced by `decoder:created` / `decoder:removed`). Hide or group them in decoder lists.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

`health` after an unexpected exit:

- `"restarting"`: the process exited without being asked to stop and an
  automatic restart is scheduled at `nextRestartAt`. The restarted run reports
  `"running"` (then `"idle"` as usual).
- `"faulted"` with `nextRestartAt` (or with `running: true`): crash loop.
  `health.faultAfterFailures` (default 5) consecutive runs ended without output
  and before 30 s. Retries continue at the maximum backoff (30 s); a retry run
  stays `"faulted"` on probation until it produces output or stays up 30 s,
  then returns to `"running"`.
- `"faulted"` with `running: false` and no `nextRestartAt`: terminal. The
  restart budget (`maxRestarts`, unlimited by default) is exhausted, an explicit
  start failed, or the operator stopped a faulted decoder; an explicit
  start/restart is required.

An explicit stop cancels a pending restart; a `"restarting"` decoder then
reports `"running"` with `running: false` (a fault stays visible until the next
explicit start). Use `restartCount` and `lastError` to explain these states.

##### Rate plan and reversible suspension

`rateAssessment` is the decoder instance's plan for its source's current
sample rate: `verdict` (`best` | `acceptable` | `unusable` | `unknown`), the
observed `sourceRateHz`, `frontendRateHz` (IQ rate after the decoder's own
decimation/resampling) and `decoderInputRateHz` (what the program reads on
stdin), the `adaptation`, and for `unusable` the `reasonCode`,
`requiredMinimumHz` and `requirementBasis`. Built-in minimums are
implementation facts (`"implementation"`): the audio decoders need at least
their demod rate (48 kHz; 24 kHz for acarsdec), LoRa at least its bandwidth.
readsb, AIS-catcher, dumpvdl2 and rtl_433 report `unknown` with observed rates
until fixture-verified requirements exist; external-input decoders report
`external-input`.

| Field            | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `desiredRunning` | Operator intent: `true` after start/restart, `false` after stop.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `suspended`      | Wanted but held back because the source rate makes this instance `unusable` or the tuned band covers none of its targets, or a scanner sweep holds its source. The decoder keeps its source reservation and `sourceId` and is never moved to another source.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `suspension`     | `{ reasonCode, since }` (ISO-8601), present only while suspended. `reasonCode` is a rate reason, `"frequency-out-of-band"`, `"capture-too-narrow"` (the band is in view but no channel of at least 250 kHz fits the capture window), `"no-channel-selected"` (the band is in view but no channel is chosen yet: no VFO and no band-plan channel), `"tuner-scanning"` (a scanner sweep holds the source for its whole duration; a manual start answers 409 `SOURCE_HELD_BY_SCANNER`; the decoder resumes when the sweep ends), or `"source-paused"` (the source's receiver feed is paused, see [pause and resume](#post-apisourcesidpause-and-post-apisourcesidresume); it outranks every other reason, a manual start is recorded and stays suspended, and the decoder resumes with the feed). |
| `transition`     | `"suspending"` or `"resuming"`, present only during a transition. A lasting `"suspending"` means the stop failed and the process may still run (`running` stays truthful).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `startMode`      | `"auto"` or `"operator"`, sent while `desiredRunning` is true. `"operator"` = started by hand via `POST /api/decoders/:id/start` (never band-suspended; a rate suspension still applies). Boot starts are `"auto"`. Stop clears it, restart keeps it, a core restart returns every decoder to `"auto"`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

A fixed raw channel waits with `source-rate-unknown` until the receiver's
sample rate and centre frequency are known. If a decoder fails to restart
after a retune, its usual retry delay applies while other channels resume.

A decoder that is running is suspended when its source changes to an unusable
rate and resumed when the rate becomes usable again (or the source reconnects
with a usable rate). Suspension does not set `lastError` or count restarts,
and leaves `health` unchanged except that a pending automatic restart is
cancelled (`"restarting"` becomes `"running"`, as on an explicit stop). A removed source leaves a suspended decoder suspended and a
running decoder running. Render `suspended` ahead of `health`.

##### Band check and band suspension

`bandAssessment` says whether the source centre lets the instance receive its
band: `verdict` (`in-band` | `out-of-band` | `unknown`), `targetsHz` and/or
`rangesHz` (`[{ minHz, maxHz }]`), `basis`, `captureCenterHz` and
`windowHalfWidthHz`, plus `region` (`{ code, source }`, when a regional default
produced the band), `overrideSource` (`"config"` | `"api"`, when `basis` is
`"override"`) and `followCenter: true` (when the decoder decodes the capture
centre itself, so `targetsHz` are the edges of the band it follows). The window half-width `h` is 0.8 of half the span the pipeline
really sees, i.e. the capture or, when narrower, the decoder's own frontend
(an audio demodulator keeps only about ±19 kHz at a 48 kHz demod rate,
acarsdec about ±9.6 kHz; a resampler never adds span). With `c` the capture
centre:

- a target `t` fits when `|t − c| ≤ h`;
- a range fits when `minHz − h ≤ c ≤ maxHz + h` (a range `{ t, t }` is target `t`);
- in band when any target or range fits. With neither: `unknown` /
  `no-target-frequency`; a missing centre or rate: `unknown` /
  `source-center-unknown`.

**Precedence** (first match wins; `basis` in parentheses):

1. The decoder reads its own SDR (readsb `rtlTcpHost`) → `unknown`.
2. API band override, `PUT /api/decoders/:id/band` (`override`, `overrideSource: "api"`).
3. Config band override, `decoders[].band` (`override`, `overrideSource: "config"`).
4. Configured `frequencies` / `options.frequencies` / `options.frequency` (`configured`).
5. The decoder picks its own channels (ais-catcher `-c…` in `extraArgs`) → `unknown`.
6. Built-in default for the decoder type and region (`region-default`).
7. The decoder's protocol or own default (`protocol` / `decoder-default`).

The API and config override layers merge field-wise (API wins per field): the
band (`rangesHz` + `targetsHz` as one unit), `region` and `bandSuspension`. An
override changes band admission only, never the process arguments.

| Decoder                        | Band without a configured frequency or override                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| acarsdec                       | 129–137 MHz (`region-default`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| dsd-fme                        | 136–174, 380–512, 764–941 MHz (`region-default`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| direwolf                       | APRS per region: EU 144.800, US/CA 144.390, AU 145.175, NZ 144.575, JP 144.660, CN 144.640 MHz, plus 145.825 MHz ISS (`region-default`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| rtl433                         | ISM/SRD ranges per region, e.g. EU 433.05–434.79 and 863–870 MHz (`region-default`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| multimon-ng                    | paging modes only (POCSAG, FLEX; the default): its region's paging ranges, the band catalogue's paging-only plans (137–174 MHz; EU without 169.4–169.475 MHz) plus EU 466.025–466.230 MHz and US/CA 929.0–932.0 MHz (`region-default`); AFSK1200 adds the region's APRS ranges, its amateur 2 m and 70 cm bands, 145.825 MHz ± 12.5 kHz (ISS) and 437.775–437.825 MHz (satellite packet), DTMF its analog-FM voice ranges, FSK9600 its amateur 2 m and 70 cm bands (catalogue in EU, US, CA; ITU-wide 144–146 and 430–440 MHz elsewhere) and EAS 162.400–162.550 MHz (US, CA; none elsewhere); a mode whose service has no band data in the region → `unknown`; explicit channel pins always → `unknown` |
| readsb (stdin)                 | 1 090 MHz (`protocol`); rtlTcpHost mode is external                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ais-catcher                    | 161.975 and 162.025 MHz (`protocol`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| dumpvdl2                       | its channel list: configured, else the built-in default the process actually decodes (`decoder-default`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| dumpvdl2 `followCenter`        | the configured list bounds the band it follows; no configured list → `unknown`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| lora-meshtastic                | configured `frequency` (`configured`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| lora-meshtastic `followCenter` | a top-level `frequencies` list bounds the band it follows (`configured`); without one, the Meshtastic firmware range of its `options.region` (`decoder-default`, e.g. EU_868 869.4–869.65 MHz)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

A `followCenter` decoder decodes the source centre itself, so it is in band
anywhere from its lowest to its highest declared frequency, widened by the
window, not only near one of them.

**Region.** `region` (YAML) or `WAVEKIT_REGION`: `EU`, `US`, `CA`, `AU`, `NZ`,
`JP`, `CN` (case-insensitive; codes name band plans: `EU` is CEPT / IARU
Region 1, incl. the UK, Switzerland, Norway). Unset, core guesses once at
startup from `TZ`, the system time zone, then `LC_ALL` / `LC_CTYPE` / `LANG`,
then the Intl locale, else `EU` (`source`: `configured`, `guessed:tz`,
`guessed:intl-timezone`, `guessed:locale-env`, `guessed:intl-locale`,
`default`). A decoder `band.region` gives that decoder `source: "decoder"`.
The effective region is logged at startup and always shown by
`GET /api/decoders/:id/band`, so a wrong guess is visible and fixable.

A wanted decoder whose band is out of band is suspended with reason
`"frequency-out-of-band"` (same semantics as a rate suspension) and resumes
when a retune brings it back. When the band overlaps the capture window but
the decoder's channel cannot fit inside it, the reason is
`"capture-too-narrow"` instead. The built-in rtl_433 decoder reads the whole
capture (no channel, no resampling) when its band overlaps the window and the
capture rate is 250 ksps to 2.4 Msps: the band plan decides whether it runs,
never which part of the capture it hears, so a device just past the band-plan
edge still decodes. Its placement then has `reach: "raw"` and no `channelHz`. rtl_433 runs with `-f`
set to the centre of the IQ it reads and `-M level`, so each of its events
also carries `freq` (MHz), `rssi`, `snr` and `noise`. An Activity row from a placement with no
target frequency takes `frequencyHz` from that `freq` when it lies within the usable 80 % of
the capture around the centre rtl_433 started on, and is null otherwise, also after a retune
with no restart, since `-f` is fixed at its start. Older rows stay null.
At faster captures it narrows a channel (1 MHz down to 250 kHz) to fit. A band-plan channel inside the
window whose passband the window cannot hold is a fit failure too. A fit failure
is physical: it is reported for `always`, operator starts and band opt-outs as
well (a LoRa `always` decoder whose regional slot cannot fit the capture). When the band is in view but
no channel is chosen yet (a band-plan decoder such as DMR or POCSAG with no
VFO and no band-plan channel), the reason is `"no-channel-selected"`. The
reason always agrees with `bandAssessment`. `since` restarts whenever the
reason changes or the decoder ran in between. An unusable rate takes
precedence as the reason. `unknown` (no band, a source without `centerFreq`, external input)
never suspends. A decoder started by hand (`startMode: "operator"`) is never
band-suspended, and `band.bandSuspension: false` (config or API) is the
durable per-decoder opt-out. The check trusts `caps.centerFreq`, which only follows retunes made
through the tuner API or the relay; a client retuning the receiver some other
way leaves it stale (decoders then stay as they were, never newly suspended).
Centre changes are applied by the same debounced serial worker
as rate changes. `health.bandSuspension: false` keeps the assessment but never
suspends for band. The rate preview stays rate-only.

#### GET /api/decoders/:id/band

The decoder's band override layers, effective region and current assessment
(`DecoderBandSettings`):

```json
{
	"decoderId": "ism",
	"override": {
		"rangesHz": [{ "minHz": 433050000, "maxHz": 434790000 }],
		"bandSuspension": false
	},
	"configOverride": null,
	"region": { "code": "EU", "source": "guessed:tz" },
	"persisted": true,
	"bandAssessment": {
		"verdict": "in-band",
		"basis": "override",
		"overrideSource": "api",
		"...": "..."
	}
}
```

`override` is the API layer, `configOverride` the `decoders[].band` layer.
`persisted: false` means the API layer lives only in memory (the state file is
not writable, or was written by a newer core and is left untouched).

#### PUT /api/decoders/:id/band

Replaces the API layer. Body `{ rangesHz?, targetsHz?, region?,
bandSuspension? }` with at least one key (`rangesHz`: 1–32 ranges with
`minHz ≤ maxHz`; `targetsHz`: 1–64 positive Hz). Persisted by core to
`<stateDir>/decoder-band-overrides.json` and survives a restart. The band
plan is recomputed and published at once; a wanted decoder then suspends or
resumes through the serial worker (`decoder:status` again ≈300 ms later).

```bash
curl -X PUT http://localhost:9000/api/decoders/ism/band \
  -H "Content-Type: application/json" \
  -d '{ "rangesHz": [{ "minHz": 433050000, "maxHz": 434790000 }] }'
```

**Response** (200 OK): `DecoderBandSettings`. Errors: 400
`INVALID_BAND_OVERRIDE`, 404 `DECODER_NOT_FOUND`, 409
`DECODER_BAND_NOT_APPLICABLE` (external-input decoders own their device).

#### DELETE /api/decoders/:id/band

Removes the API layer (idempotent). **Response** (200 OK):
`DecoderBandSettings` with `override: null`. Same errors as PUT (no 400).

#### GET /api/decoders/rate-preview

Each decoder's `rateAssessment` for a source as if it ran at `sampleRateHz`.
Pure: nothing is tuned, no caps change, no decoder starts or stops.

```bash
curl 'http://localhost:9000/api/decoders/rate-preview?sourceId=rtl-pi&sampleRateHz=1024000'
```

**Response** (200 OK): `[{ "decoderId": "acars", "assessment": { "verdict": "acceptable", ... } }]`
for every decoder selecting that source. 404 for an unknown source; 400 for a
non-positive or non-integer rate and, for `rtl_tcp` sources, for rates
librtlsdr rejects (valid: 225001–300000 and 900001–3200000 Hz).

#### GET /api/decoders/health

The health state of every decoder (the same states the `health` WebSocket channel pushes as
`decoder:health`).

#### GET /api/decoders/efficiency

How the decoder CPU budget is spent, per source. The body is a `DecoderEfficiencyView` from
`@wavekit/api-types`: `budgetCores` and `cpuGuardPercent`, then one entry per source with the
cores in use, CPU percent, the drop state (`ok`, `dropping`, `clearing`, `unknown`), and the
`admitted` and `blocked` decoder placements with their cost in cores and, for a blocked one,
why (`budget`, `cpu`, `drops`, `late-drops`, `unknown`) and when it is retried.
`dropping` means a positive drop was observed in the last 10 seconds (the endpoint at
10 seconds is excluded). The current interval rate may already be zero. `clearing` means
fresh clean evidence is accumulating toward the separate 60-second admission hysteresis;
missing or stale evidence is `unknown`. Waiting admissions recheck when that clean window
completes, without an additional drop rejection backoff.

An admitted automatic decoder outside the tuned band that is losing its own input while the
host is busy carries `hostExcusedLoss: { cause: "host-busy", since, windows }`: the host's CPU
(not the core's own) explains the loss, so the decoder is not late-stopped for it, and the loss
is shown here instead of being silent. `since` is when the excuse began (ISO time) and
`windows` how many of the latest three 10-second late-drop windows it covers. It appears only
once the excused loss would have late-stopped the decoder without the excuse (two of the three
windows). The field goes away when the host calms, when the decoder is stopped or condemned, while
a newer decoder on the same source is on probation, or 30 seconds (a full set of three windows)
after its newest excused window; until then `windows` keeps its latest count. The core logs one
warning when it appears and one info line when it goes.

#### GET /api/decoders/efficiency/budget

Returns `{ cpuBudgetCores, resolved, source }`. `source` is `"saved"` for a persisted
override, `"config"` for a startup configuration value, or `"default"` for the default
auto policy. Older cores may omit `source`. A saved override is logged once at startup with its validated value. The requested value is `"auto"` or a number;
`resolved` includes `mode`, `cores`, `label`, and, in auto mode, `cpus` (available CPU
capacity after the process limit and cgroup quota). The efficiency response also includes
this resolution as `budget`, alongside the numeric `budgetCores`. Auto sizing supports
cgroup v1/v2 and hybrid quotas, including ancestors. Its 0.75-core floor is capped
at quota: below 0.75 cores, auto uses `min(0.75, quota)` and never exceeds quota.

#### PUT /api/decoders/efficiency/budget

Protected settings write, with the same bearer/session, origin and CSRF requirements as
other decoder settings writes. Send `{ "cpuBudgetCores": "auto" }` or a finite number
strictly greater than zero and at most 64. Unknown fields and invalid values return 400.
The route is absent without the settings write authorizer; GET follows normal API read
access. A successful response returns the same shape as GET with `Cache-Control: no-store`.

An optional `expected` field (`"auto"` or a number, validated like `cpuBudgetCores`) makes the
write conditional: the budget is saved only while the stored `cpuBudgetCores` still equals
`expected`. Otherwise the response is 409
`{ "code": "EFFICIENCY_BUDGET_CONFLICT", "current": <GET shape> }` and nothing changes. The
comparison runs in the same serialized update queue as the write, so no other update lands
between them. Without `expected` the write applies unconditionally. Older cores reject the
field with 400.

Updates are serialized and saved to `<stateDir>/decoder-efficiency.json` with the shared
atomic temporary-file, fsync and rename writer before applying to admission and activity
allocation. The saved override survives restart and takes precedence over startup config.
A failed save returns 503 and keeps the previous live budget. If the change notification
hook fails after saving and publishing the live value, the request still succeeds with
that value and the failure is logged. Set `"auto"` to restore
automatic sizing. Each successful change re-evaluates activity slot allocation and retries
placements refused for budget without waiting for their previous retry deadline. Refusals
for CPU pressure, drops or missing evidence retain their existing deadlines and safeguards.
Raising the budget can add secondary activity channels within the configured slot limits.
Reducing it restricts new admissions and takes effect on activity slots at the next
reconciliation: secondary activity channels beyond the smaller slot allocation stop
regardless of dwell. Primary placements follow the existing displacement rules, and
configured decoders are not forcibly stopped by a budget change.

#### GET /api/decoders/types

Registered decoder types: `[{ type, caps, options? }]`. `options` lists
one descriptor per documented option key of the type, sorted by key: `{ key,
type, enumValues?, min?, max?, unit?, default, secret, effect: "restart",
description }`. It is absent for a type without an option schema. Keys whose
value is key material or may carry it (Meshtastic `channelKey`, dsd-fme
`extraArgs`) have `secret: true`; the config export redacts them. Every option
takes effect on the next start (`effect: "restart"`).

The 2026-10-16 core adds `patchable` to a descriptor: `true` when the protected
`PATCH /api/decoders/:id` may set the key (see
[decoder settings](#get-apidecodersidsettings)). Absent means false, so an
older core reads as not patchable. Patchable keys are receive tuning and
decode parameters whose value is a bounded number, a boolean or a closed set:

| Type              | Patchable keys                                                                                                                         |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| every type        | `frequency`, `frequencies` (lora-meshtastic: `frequency` only)                                                                         |
| `ais-catcher`     | `gain`, `ppm`                                                                                                                          |
| `readsb`          | `ppm`                                                                                                                                  |
| `dsd-fme`         | `channelsHz`¹, `callStartDelayMs`, `callTimeoutMs`, `minCallDurationMs`, `fmGain`, `enableIqAgc`, `receiveFilter`, `carrierCorrection` |
| `multimon-ng`     | `channelsHz`¹, `fmGain`, `modes`, `verbosity`                                                                                          |
| `direwolf`        | `channelsHz`¹                                                                                                                          |
| `rtl433`          | `analyze`, `protocols`                                                                                                                 |
| `lora-meshtastic` | `preset`, `region`, `bandwidth`, `spreadingFactor`, `codingRate`                                                                       |

¹ Only on a catalogue decoder or one with `useChannelizer: true`; see below.

Never patchable, by meaning: `extraArgs`; secrets; free-text `string` and
`object` options; a `string-list` without a closed set; anything naming a path,
file, directory, host, address, port, device, serial, URL or station identity
(`lat`, `lon`, `callsign`); output routing (`output*`, `udp*`, `agwPort`,
`kissPort`); recording, retention and debug capture; the input format; the
rate-plan inputs (`inputSampleRate`, `targetSampleRate`, `inputCenterFreq`,
`followCenter`, `sampleRate`, `channelHz`, `offsetHz`, lora `oversampling`);
and any key the digital-voice preparation reads or rewrites (dsd-fme `mode`,
`output`, `udpHost`, `udpPort`, `voiceSlot`). For the channel decoders
(dsd-fme, multimon-ng, direwolf) `channelHz` and `offsetHz` stay config-file keys
because they set the raw input's rate plan; `channelsHz`, the absolute channel
centres in Hz, is runtime-patchable only on a decoder that uses channel placements:
a catalogue decoder or a YAML decoder with `useChannelizer: true`. There a new list
takes effect after the decoder's next start. On any other decoder a non-empty
`channelsHz` list would be stored and never decoded (it keeps reading the raw
capture at its centre), so the PATCH is refused with `DECODER_OPTION_NOT_PATCHABLE`
(`keys: ["channelsHz"]`) and a `fields` entry for `options.channelsHz` naming the
supported ways: set `useChannelizer: true` with `channelsHz` in the YAML config, or
use the activity slots. A `null` or empty list (a revert) is not refused, a
malformed value is `DECODER_OPTIONS_INVALID`, and a stale `If-Match` is answered
412 `DECODER_SETTINGS_REVISION_MISMATCH` first. A type without the `channelsHz`
option (acarsdec, readsb) gets the usual answer for an undocumented key. A string `gain` (readsb,
dumpvdl2) and options an adapter does not use (acarsdec `gain`, dumpvdl2 `ppm`)
stay false. The core re-checks these rules at runtime, not only through the
descriptors.

Bounded options. Every built-in adapter reads its numeric options through
one helper. The helper coerces numeric text as the option schema does. A
non-finite or non-numeric value counts as absent, so the adapter default
applies. A value out of range is clamped to the option's bounds. One warning
is logged per decoder and key, naming the key and the issue, never the value.
Decoder logs carry no option text. The schemas and descriptors carry the same
bounds. Argv and pipeline commands for every decoder in `config/*.yaml` and the
test fixtures are byte-identical to before. A shell pipeline (`sh -c`) carries
an option only as a finite number formatted by the helper (for example the
csdr `gain` stage): `fmGain: "1; rm -rf /"` counts as absent, so only a number reaches the shell.

| Option                                                        | Bound                                                                              |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `ppm`                                                         | −1000 to 1000                                                                      |
| ports (`udpPort` and others)                                  | 1–65535 (dsd-fme `udpPort` out of range is dropped, not clamped)                   |
| `inputSampleRate`                                             | 1 kHz–64 Msps (demod bases, multimon-ng, dsd-fme, rtl_433); 1 kHz–10 Msps (others) |
| ais-catcher `gain`                                            | 0–60 dB                                                                            |
| readsb `gain`                                                 | −10 to 60 dB or `auto`; other text is dropped                                      |
| dumpvdl2 `targetSampleRate`                                   | 105 000–2 100 000 (oversample 1–20); `frequencies` 1 Hz–6 GHz                      |
| rtl_433 `targetSampleRate`                                    | 250 kHz–3.2 Msps                                                                   |
| multimon-ng `verbosity`                                       | integer 0–10 (one `-v` per step)                                                   |
| multimon-ng high-pass / low-pass, filter gain, `fmGain`       | 0–11 025 Hz; ±60 dB; linear 0–1000                                                 |
| dsd-fme durations, `callTimeoutMs`, retention, total size     | 0–24 h; (0, 24 h]; at most 8760 h; at most 1 048 576 MB                            |
| demod base `filterTransition`, `filterCutoff`, `audioLowPass` | 0–0.5; 0–0.5; 0–96 kHz                                                             |
| direwolf `sampleRate`                                         | 8–192 kHz                                                                          |

Arrays that become argv entries are bounded. Entries past a bound are dropped
with a key-only warning:

- `frequencies`: at most 8 for acarsdec and dumpvdl2, at most 64 for multimon-ng.
- rtl_433 `protocols`: at most 256, ids 0–999. A list whose every entry is
  invalid gives no `-R`, which means rtl_433's defaults, the same as absent.
- multimon-ng `modes`: deduplicated, at most 8.
- `extraArgs` (every adapter): at most 64 entries. Each entry must be a string
  of at most 4 096 bytes, and all entries together at most 65 536 bytes.

`extraArgs` is the operator's escape hatch: config only, with no flag allowlist.

#### GET /api/decoders/summary

Returns a compact array, one entry per decoder: `id`, `name` (the plain name of
the decoder type, such as "ADS-B" for `readsb` or "Pager" for `multimon-ng`;
"Decoder" for a type the core does not name), `protocol` (adapter type),
`state` (`running` or `stopped`), `placements` (running placements only, each with
`sourceId` and `frequencyHz`, null when unknown), `eventsOut`, `lastOutputAt`
(ISO time or null), `suspensionReason` (reason code or null), and `health`.
It omits rate histories, capabilities and band assessments. Without a placement
view, a running decoder has one placement using its assigned source and its single
declared target, if unambiguous; unknown source or frequency is null.

Health precedence is: **failed** for faulted/restarting health; **suspended**
when a suspension flag or reason is set; **decoding** when running with output
at most 60 seconds old (60 × 1,000 = 60,000 ms, inclusive); **idle** otherwise.
A future output timestamp is idle. Historical `lastError` alone does not mark
a recovered decoder failed. This is recent output evidence, not a signal-quality
verdict. Read access is the same as other decoder GET routes.

A decoder whose placement workers run (instance ids `<decoder>#<channel>@<source>`)
counts as running, and its `lastOutputAt` is the newest output of the decoder and
its workers.

Each entry also carries `verdict`: `{ code, text, actions }`. `text` is one short
sentence of at most 160 characters, such as "ADS-B paused: CPU budget full". `code` is
one of `decoding`, `listening` (running, nothing decoded for 60 s), `starting`, `off`
(mode off), `stopped` (stopped by the operator), `failed`, `out-of-band`,
`no-channel`, `capture-too-narrow`, `source-unavailable`, `source-paused` (the
source's receiver feed is paused; text "waiting: Receiver paused", the Resume
being the `resume-source` action),
`unsupported-rate`,
`scanner-busy`, `efficiency-budget`, `efficiency-cpu`, `efficiency-drops`,
`efficiency-late-drops`, `efficiency-waiting`, `decoder-unavailable`,
`channelizer-unavailable` or `unknown`. `actions` lists suggestions from `turn-on`,
`start`, `restart`, `tune-to-band`, `raise-sample-rate`, `lower-sample-rate`,
`change-sample-rate`, `check-source`, `resume-source`, `pause-scanner`, `raise-budget`,
`turn-off-others`, `install-decoder` and `enable-channelizer`, most helpful first.
Both sets are closed (`DECODER_VERDICT_CODES`, `DECODER_VERDICT_ACTIONS` and
`decoderVerdictSchema` in `@wavekit/api-types`); a client treats an unknown code as
`unknown` and ignores an unknown action. Two optional fields qualify a verdict: `cause`
(`host` while the host is busy, `decoder` for a decoder stopped for its own loss) and
`retryAt` (ISO time a decoder stopped for loss is tried again). While the decoder's source
drops samples for host starvation (`hostBusy` on the status), a running decoder reads
"<name> decoding: host busy: samples were dropped on several streams" (or `listening:`) with
no action, and a loss stop the host caused reads "<name> paused: host busy: samples were
dropped on several streams" with `turn-off-others` and `pause-scanner`, never
`lower-sample-rate`. A loss stop with a future retry ends "; retrying in <n> s".
Precedence: failed, off, stopped,
suspended (a paused feed, then efficiency detail), decoding, listening, starting. A budget
suspension with no efficiency detail reads `efficiency-budget`; one with a detail the
core does not recognise reads `unknown` with no action.

A `failed` decoder the manager is already restarting on its own (a restart is
scheduled, its health is `restarting`, or it faulted while still running) reads
"<name> failed: restarting on its own" with no actions: offering a restart would
only race the one already coming. Any other failure reads "<name> failed to run"
with `restart`.

**Frame counters.** A decoder whose adapter reports them also carries `counters`:
one entry per counter name, `{ total, perMin }`. `total` counts since the core
started and never goes down, even when the decoder process restarts; `perMin` is the
growth over the last minute (six 10-second buckets, the newest one partial). Names
come from a closed list (`DECODER_COUNTER_NAMES` in `@wavekit/api-types`), each with a
class: `inputSamples` (input), `preambles`, `detections` and `headersOk` (heard:
something that looked like the protocol), `framesOk` (decoded), `crcBad`, `fecBad`
and `parseDrops` (heard but rejected). A decoder reports only the names it has:

| Decoder           | Counters                                                                            | Source                                              |
| ----------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------- |
| `lora-meshtastic` | `inputSamples`, `preambles`, `headersOk`, `framesOk`, `crcBad`, `parseDrops`        | the wrapper's stats line, every 10 s and at exit    |
| `rtl433`          | `detections` (OOK and FSK pulse packages), `framesOk` (decoded events)              | rtl_433's `-M stats:1:10` report (JSON output only) |
| `dsd-fme`         | `detections` (`Sync:` lines), `framesOk` (checked link control), `crcBad`, `fecBad` | lines the adapter already parses, sent every 10 s   |

On a `listening` verdict, a decoder with a heard (or rejected) counter and `framesOk`
also carries `reception`: `heard-undecoded` when it heard something but decoded none
of it, `nothing-heard` when it heard nothing it recognises. Only the current listening
period counts, kept for the decoder and for each of its channel placements: a
placement's period begins each time it starts, restarts or moves to another channel
or capture centre, and a removed placement takes what it heard with it, so signals
heard before a retune, a restart or on a channel no longer placed never describe the
air the decoder listens to now, while `counters` keep their totals. Counts batched
before a move go to the old period, and a tool's first own stats report after a
move counts toward `counters` only, however late it arrives, since its interval
still covers air from before the move. Before its first decode in the
period, anything heard in the period decides; after one, the last minute alone does. A counter whose last
growth is more than 2 hours old no longer counts, so a 90-minute dwell keeps every
burst it heard with 30 minutes to read the result. The verdict sentence then
reads "<name> listening: heard signals but decoded none" or "<name> listening:
heard nothing it recognises". After a long dwell with no output, `heard-undecoded`
points at the decoder (a wrong key, preset or CRC failures), `nothing-heard` at the
air or the reception. Older cores and other decoders omit both fields.

**Query parameter `hz`** (optional): a frequency in Hz. With it, every entry also
carries `coversHz`, a boolean that says whether the decoder's own band holds that
frequency; without it the field is absent. The band is the decoder's band
assessment (its targets and ranges); before the first assessment (at boot, before
the source reports its capabilities) or when the assessment names no band, the
decoder's fixed target frequencies: its configured targets, minus any that only
follow the tuner (a VFO, fallback or centre placement, or the default channel of a
single-channel audio decoder such as multimon-ng, which sits on the VFO or the
tuned centre). A band holds `hz` within 200 kHz of a
target, anywhere between two neighbouring targets of one channel cluster (at most
2.4 MHz apart, a fixed gap that does not follow the source rate, such as VDL2's
channels; targets further apart are separate bands, so the catalogue LoRa
decoder's EU slots at 433.875 and 869.525 MHz cover only 433.675–434.075 and
869.325–869.725 MHz, never the frequencies between them), or inside one of its
ranges widened by 200 kHz. A `followCenter` assessment holds its whole span
from the lowest to the highest target widened by 200 kHz, however wide (LoRa
following 902–928 MHz covers 915 MHz). A decoder with no band at all covers `hz` only when a
built-in band plan range holding `hz` lists one of its protocols. A frequency that
only follows the tuner never makes a decoder cover it, and scanner probes never
cover. `hz` must be a positive finite number up to
`DECODER_SUMMARY_MAX_HZ` (100 GHz, 100,000,000,000 Hz, inclusive, exported from
`@wavekit/api-types`). Anything else (zero, a negative number, `Infinity`, text,
an empty value or a value past the bound) answers 400:

```json
{
	"error": "ValidationError",
	"code": "VALIDATION_ERROR",
	"message": "Invalid query parameter: hz: number (> 0, <= 100000000000), Hz",
	"fields": [{ "field": "hz", "expected": "number (> 0, <= 100000000000), Hz" }]
}
```

```bash
curl "http://localhost:9000/api/decoders/summary?hz=1090000000"
```

**Quiet or broken.** `verdict.code` separates the two; `input` says whether samples reach the decoder, from the activity of its sources (`flowing`, `none`, or `unknown` when the core cannot say: no source of its own, or one just connecting or backed up). `health: idle` alone says neither: it means no output in the last minute.

| `verdict.code`       | `input`                | Reads as                                                                                                                                                                                                                                     |
| -------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `decoding`           | any                    | Working: output in the last minute                                                                                                                                                                                                           |
| `listening`          | `flowing` or `unknown` | Quiet: running, nothing decodable in the last minute, so sparse traffic reads here between bursts. `reception` says more                                                                                                                     |
| `source-unavailable` | `none`                 | Broken: running but no input, its source delivers no samples. Read the source's [`verdict`](#get-apisources). A source in the recovery of a commanded rate change (at most 9 s) reads `unknown` instead; a recording that ended stays `none` |
| `failed`             | any                    | Broken: the process crashed or fails to start. `lastError` is on `GET /api/decoders/:id`                                                                                                                                                     |
| `starting`           | any                    | Wanted, not running yet                                                                                                                                                                                                                      |

`input` follows the source, not the decoder's own pipe: a decoder whose branch alone stopped while its source streams still reads `flowing`. `lastOutputAt` is the newest of the decoder and its placement workers (ids `<decoder>#<channel>@<source>`).

#### GET /api/decoders/:id

Get status of a specific decoder.

```bash
curl http://localhost:9000/api/decoders/dsd-main
```

**Response**:

```json
{
	"id": "dsd-main",
	"type": "dsd-fme",
	"enabled": true,
	"running": true,
	"health": "running",
	"pid": 1234,
	"uptime": 3590,
	"sourceId": "rtl-pi",
	"stats": {
		"bytesIn": 423000000,
		"eventsOut": 847,
		"errors": 2
	},
	"lastOutput": {
		"timestamp": "2026-01-09T14:23:45.123Z",
		"decoder": "dsd-main",
		"type": "call",
		"data": {
			"talkgroup": 1234,
			"source": 5678,
			"mode": "DMR"
		}
	}
}
```

#### POST /api/decoders/:id/start

Start a decoder. Optional body `{ "pin": boolean }` (default `true`; no body
behaves as `pin: true`). A pinned start records `startMode: "operator"`: the
decoder runs wherever the source is tuned and is never band-suspended. On an
unusable source rate the start is recorded instead: 200 with the full status
(`suspended: true`, `suspension`, `rateAssessment`), never 409. A start of the
tuned decoder (its band holds the tuned frequency, or no other decoder runs) that
the efficiency gate stopped for loss (`drops`, `cpu`, `late-drops`) clears that stop
and its backoff and re-admits it on probation. When the start stays suspended,
`message` names the real reason, for example "start recorded; suspended: the CPU
budget is full" or "start recorded; suspended: it dropped samples while it ran;
retries at <ISO time>".

| Decoder state  | No body                                                | `{ "pin": true }`        | `{ "pin": false }`                                   |
| -------------- | ------------------------------------------------------ | ------------------------ | ---------------------------------------------------- |
| stopped        | start as `"operator"`                                  | same                     | start as `"auto"` (may band-suspend at once)         |
| band-suspended | pin + resume ("run anyway")                            | same                     | 200 no-op, stays `"auto"`                            |
| rate-suspended | 200 no-op, pin recorded (holds when the rate recovers) | same                     | 200 no-op, mode `"auto"`                             |
| running        | 409 `DECODER_ALREADY_RUNNING`                          | 200, mode → `"operator"` | 200, mode → `"auto"`; band re-evaluated, may suspend |

An invalid body is 400 `INVALID_START_REQUEST`. `/restart` keeps the current
mode; `/stop` clears it.

```bash
curl -X POST http://localhost:9000/api/decoders/dsd-main/start
```

**Response** (200 OK):

```json
{
	"id": "dsd-main",
	"running": true,
	"pid": 1234,
	"message": "Decoder started"
}
```

#### POST /api/decoders/:id/stop

Stop a decoder. Also accepted (200) for a decoder that is not running but
still wanted: suspended, waiting in restart backoff, or terminally faulted. 409 only when neither
running nor wanted. Stopping clears intent and any suspension and releases the
source reservation.

```bash
curl -X POST http://localhost:9000/api/decoders/dsd-main/stop
```

**Response** (200 OK):

```json
{
	"id": "dsd-main",
	"running": false,
	"message": "Decoder stopped"
}
```

#### POST /api/decoders/:id/restart

Restart a decoder.

```bash
curl -X POST http://localhost:9000/api/decoders/dsd-main/restart
```

**Response** (200 OK):

```json
{
	"id": "dsd-main",
	"running": true,
	"pid": 1235,
	"message": "Decoder restarted"
}
```

#### GET /api/decoders/:id/log

`?lines=N` (1–500, default 200) returns the newest captured lines of the decoder
process's stdout and stderr: `{ decoderId, lines: [{ stream: "stdout" | "stderr",
line }] }`, oldest first. Each decoder keeps at most 500 lines of 4096 characters.
These are raw decoder output and can contain decoded data; network frames from
producers such as readsb are not turned into log lines. 404 for an unknown id.

#### GET /api/decoders/:id/settings

Decoder settings ([spec](specs/web-gaps-8/requirements.md)). A persisted
override layer, `<stateDir>/decoder-settings.json`, holds per decoder id and
type an optional `enabled` and a map of option values. Precedence: override >
configuration (YAML with `WAVEKIT_` environment overrides) > adapter default.
The loaded configuration is never mutated, and `GET /api/config/export` stays
the YAML/env configuration (overrides are not exported). The store loads in
both access modes, so overrides written in protected mode keep applying; the
routes exist only in protected mode (`DECODER_SETTINGS_REQUIRES_ACCESS`).

GET runs under root admission (an authenticated browser session or device) and
answers `DecoderSettingsView` with `Cache-Control: no-store`:

```json
{
	"decoderId": "dsd-main",
	"type": "dsd-fme",
	"revision": 3,
	"enabled": { "value": true, "source": "config" },
	"options": [
		{
			"key": "callTimeoutMs",
			"source": "override",
			"patchable": true,
			"secret": false,
			"present": true,
			"value": 2500
		},
		{
			"key": "udpPort",
			"source": "config",
			"patchable": false,
			"secret": false,
			"present": true
		}
	],
	"undocumentedKeys": 0,
	"pendingRestart": true
}
```

- `options` lists every documented key of the type in descriptor order with
  its `source` (`override`, `config` or `default`), `patchable`, `secret` and
  `present` (an override or the configuration sets it). `value` appears only
  on a patchable, non-secret key (null = the adapter default applies); secret
  and non-patchable keys show only `{ present }`. A frequency key that a
  higher-priority source shadows (top-level `frequencies` over
  `options.frequencies` over `options.frequency`) is `patchable: false` for
  that decoder, and PATCH refuses it with `DECODER_OPTION_NOT_PATCHABLE`
  (a revert with null stays allowed). For multimon-ng, direwolf and dsd-fme,
  `channelsHz` is also `patchable: false` on a YAML decoder without
  `useChannelizer: true`. The type descriptor describes support across instances.
  Use this settings view to decide whether to offer channel list edits.
- `undocumentedKeys` counts configured keys the type does not document; they
  are never named.
- `enabled` is autostart at boot: it is applied when the decoder is created at
  WaveKit startup and never starts or stops a running decoder.
- `pendingRestart` is true while the running instance does not yet have the
  effective options.
- `overrideIgnored: "type-changed"`: the stored entry has another type than
  the configured decoder; it is ignored until a PATCH replaces it. Entries for
  ids that are not configured are kept in the file, ignored and logged as a
  count (no ids).

404 `DECODER_NOT_FOUND` for an unknown id, 409 `DECODER_OWNED_BY_SCANNER` for
a scanner probe.

#### PATCH /api/decoders/:id

Protected mode: a JSON merge patch of the settings, re-authorized like the
other protected mutations. Body `{ enabled?: boolean | null, options?: { <key>:
value | null } }`: a value sets the override, `null` removes it (the configured
value or the default applies again), an absent key is unchanged; at least one
key, at most 64 option keys, only `enabled` and `options` (checked strictly,
no coercion: `"true"` is not a boolean). Optional `If-Match: <revision>`
(`W/"n"`, `"n"` or `n`; the `revision` of the view) guards against a lost
update.

```bash
curl -X PATCH http://localhost:9000/api/decoders/dsd-main \
	-H 'Content-Type: application/json' -H 'If-Match: 3' \
	-d '{"options":{"callTimeoutMs":3000,"fmGain":null}}'
```

200 `DecoderSettingsUpdateResult`: `{ settings, revision, changed,
pendingRestart, restartRequired, restartOptions, restartCall, message }`, where
`changed` lists the keys whose effective value changed (`enabled` first, then
options in descriptor order). `restartRequired` is true when the decoder is running
and does not yet use the effective options; `restartCall` then names the call that
applies them (`POST /api/decoders/<id>/restart`), else it is null. A decoder that is not
running applies them when it next starts: `message` names `POST /api/decoders/<id>/start`
only for a stopped decoder that call would run; one restarting or backing off applies them
at its next supervised restart, and one disabled, in mode `off`, suspended or
efficiency-gated gets no call. `restartOptions` lists the option keys this PATCH
changed. `enabled` and `mode` never need a restart. `message` says it in a sentence.

Each patched key is validated with its own option schema, and the merged
effective options with the type's cross-key rules; a problem already present in
configured keys the patch does not touch never fails the patch. A refused
patch changes nothing. Error bodies `{ error, code, message, issues?, keys?,
unknownKeys? }` never carry a submitted value:

| Status | Code                                 | When                                                                                                                                                                                        |
| ------ | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `DECODER_OPTIONS_INVALID`            | bad body shape or value (`issues`: documented key, fixed rule text), malformed `If-Match`, empty id                                                                                         |
| 400    | `DECODER_OPTION_NOT_PATCHABLE`       | a documented non-patchable key (`keys`, each in `fields` with what to set instead), undocumented keys (`unknownKeys`, never named), or `channelsHz` on a decoder without channel placements |
| 404    | `DECODER_NOT_FOUND`                  | unknown decoder                                                                                                                                                                             |
| 409    | `DECODER_OWNED_BY_SCANNER`           | a scanner probe                                                                                                                                                                             |
| 412    | `DECODER_SETTINGS_REVISION_MISMATCH` | `If-Match` differs from the store revision                                                                                                                                                  |
| 413    | `DECODER_SETTINGS_LIMIT`             | body over 16 KiB, or the store would pass its bounds                                                                                                                                        |
| 503    | `DECODER_SETTINGS_STORE_UNAVAILABLE` | the store is read-only or a write failed (the in-memory layer is unchanged)                                                                                                                 |

A denial answers before the body is parsed, with the access code-only body.

Applying: the PATCH restarts nothing. It stages the effective options on the
decoder; the next start (operator start or restart, an automatic restart, or
the next boot) rebuilds the adapter from its current configuration with the
staged keys set or removed, announces it with `decoder:created` for the same
id, then starts it. Status, caps, band and rate assessment, provenance, ambient
targets, audio and digital-voice wiring follow the rebuilt instance. A rebuild
that fails keeps the previous instance and configuration, leaves the decoder
stopped with `lastError` "Decoder rebuild failed", and `pendingRestart` stays
true.

Store: writes are serialised and atomic (an exclusively created temporary
file, fsync, rename). Bounds: file 256 KiB, 256 decoder entries, 64 option keys
per entry, values of the patchable types only. A corrupt, over-bound or
unreadable file is moved aside (`decoder-settings.json.corrupt-<ms>`, one kept)
and the store starts empty with a seeded revision, so a stale `If-Match` never
matches. A missing file starts empty at revision 0. If the move fails, the
previous recovery copy stays intact and edits return 503 until a restart can
load or move the file. The store reads only a
regular file and never follows a symbolic link: a link or FIFO planted at the
path is moved aside the same way. A settings file that is a symlink (or any
non-regular file) is moved aside as unreadable and the store starts empty; the
link target is untouched; `stateDir` itself may be a symlink. A stored key that is no longer patchable or
valid is dropped in memory (counted). The file is counted in the
`decoder-overrides` storage area.

Legacy mode (and protected mode without the settings service): unchanged. A
valid body answers 501 `DECODER_CONFIG_UPDATE_UNSUPPORTED`; 404 for an unknown
decoder, 400 `NO_UPDATE_FIELDS` for an empty body; there is no GET settings
route. Edit the YAML configuration and restart WaveKit.

### Digital Voice

Decoded dsd-fme voice (DMR verified; P25, YSF, D-STAR, NXDN and ProVoice
unverified) as a continuous audio stream. See
[DIGITAL-VOICE.md](DIGITAL-VOICE.md) for the format, endpoints and limits.

Audio is served on `digitalVoice.httpPort` (default 8082), not on the API port:

- `GET /stream`, `GET /stream.wav`: the first dsd-fme decoder.
- `GET /decoders/<decoderId>/stream`, `GET /decoders/<decoderId>/stream.wav`:
  one decoder (URL-encode the id).

Mono s16le at 8000 Hz for the stream's life (`X-Audio-Format: s16le`,
`X-Sample-Rate: 8000`, `X-Channels: 1`). Exact silence between calls and during
encrypted calls; clients are never disconnected between calls. A slow client
keeps about one second of audio (older audio is dropped); a client that accepts
nothing for 30 s is disconnected.

```bash
ffplay -nodisp -fflags nobuffer -flags low_delay http://localhost:8082/stream.wav
```

#### GET /api/digital-voice/status

```bash
curl http://localhost:9000/api/digital-voice/status
```

The `recordings` counters cover this core run. `seen` counts recording attempts,
`clear` calls known clear at least once (including later revocations), and
`saved` completed files. `lost` counts each failed attempt by reason
(`noSamples`, `skew`, `noEnd`, `tooShort`, `noClearance`, `quota`, `disk`,
`memory`, or `portNotListening`). Active calls can still be awaiting a verdict.
`lost.off` counts probes with recording switched off, once per call, without a warning.
The core warns at most once per hour for each other reason.

A call can sound clear live and still have no recording.

- `noSamples` means no audio could be assigned to that call and slot, or trimming
  the uncertain tail removed every packet.
- `tooShort` means the remaining audio had less than `minVoiceMs` of nonzero samples
  (200 ms by default). Silence does not count.
- `noClearance` means the call was encrypted, lacked final proof that it was
  clear, or the voice and decoder events disagreed about the call. A live
  clear indication can be withdrawn. WaveKit withholds the audio in each case.

**Response** (`DigitalVoiceStatus` in `@wavekit/api-types`):

```json
{
	"enabled": true,
	"running": true,
	"config": {
		"enabled": true,
		"httpPort": 8082,
		"voiceSlot": "both",
		"jitterBufferMs": 400,
		"maxBufferMs": 1000
	},
	"sampleRate": 8000,
	"audioFormat": "s16le",
	"channels": 1,
	"httpUrl": "http://localhost:8082/decoders/dsd-fme/stream",
	"wavUrl": "http://localhost:8082/decoders/dsd-fme/stream.wav",
	"clientCount": 1,
	"bytesStreamed": 160000,
	"decoders": [
		{
			"decoderId": "dsd-fme",
			"mode": "auto",
			"udpPort": 41234,
			"httpUrl": "http://localhost:8082/decoders/dsd-fme/stream",
			"wavUrl": "http://localhost:8082/decoders/dsd-fme/stream.wav",
			"clientCount": 1,
			"bytesStreamed": 160000,
			"datagramsReceived": 412,
			"datagramsRejected": 0,
			"encryptedDatagramsDropped": 0,
			"droppedSamples": 0,
			"underruns": 3,
			"bufferedMs": 60,
			"voiceHold": {
				"heldMs": 1840,
				"releasedMs": 1620,
				"discardedMs": 220,
				"overflowDroppedMs": 0,
				"bufferedMs": 0
			},
			"lastDatagramAt": "2026-10-09T13:38:45.120Z",
			"call": {
				"decoderId": "dsd-fme",
				"callId": "dsd-fme-mg1x2abc-2",
				"protocol": "dmr",
				"talkgroup": 9,
				"source": 2060945,
				"slot": 1,
				"encrypted": false,
				"active": true,
				"startedAt": "2026-10-09T13:38:38.413Z"
			}
		}
	],
	"call": {
		"decoderId": "dsd-fme",
		"callId": "dsd-fme-mg1x2abc-2",
		"protocol": "dmr",
		"talkgroup": 9,
		"source": 2060945,
		"slot": 1,
		"encrypted": false,
		"active": true,
		"startedAt": "2026-10-09T13:38:38.413Z"
	}
}
```

`call` is the first active call on any decoder (else `null`); each decoder also
reports `lastCall` once a call has ended. Counters are cumulative since startup.
Each decoder's `voiceHold` reports the stream's hold of voice whose call's
encryption is not known yet ([DIGITAL-VOICE.md](DIGITAL-VOICE.md)): `heldMs`
put on hold, `releasedMs` played once the call was known clear, `discardedMs`
never played (encrypted, ended unknown, or no listener), `overflowDroppedMs`
dropped beyond the 2 s bound, and `bufferedMs`, the current lag of the most
delayed slot. Held voice is not counted in `encryptedDatagramsDropped`.

The top-level and per-decoder `httpUrl` and `wavUrl` follow the same host rule as
[`GET /api/live-audio/status`](#get-apilive-audiostatus): with
`access.publicOrigins.digitalAudio` unset, legacy mode rewrites the `localhost`
fallback per response from the request's `Host`.

#### POST /api/digital-voice/start

Starts the stream server. `409` (`DIGITAL_VOICE_UNAVAILABLE`) when no dsd-fme
decoder streams voice: digital voice was disabled at startup, or every dsd-fme
decoder sets its own `output`.

#### POST /api/digital-voice/stop

Stops the stream server and disconnects its clients. dsd-fme keeps decoding
call metadata.

### Scanner

Signal discovery scanner (operator guide: [SCANNER.md](SCANNER.md)). DTOs are in
`packages/api-types/src/scanner.ts`. Errors use the flat body of every other
route, `{ error, code, message, details? }`; the codes are listed under
[Error Responses](#scanner-and-spectrum-codes). A route answers 404
`SCANNER_NOT_FOUND` when the job, discovery, recording, evidence or capture in
its path does not exist; the service answers 404 `SCANNER_JOB_NOT_FOUND` or
`SCANNER_DISCOVERY_NOT_FOUND` for actions on a missing job or discovery.

| Task | Routes and fields |
| --- | --- |
| Prepare a scan | [Status](#get-apiscanner) · [Settings](#get-apiscannersettings) · [Update settings](#patch-apiscannersettings) · [Band plans](#get-apiscannerbandplans) · [Preview](#post-apiscannerplan) |
| Run a job | [Create](#post-apiscannerjobs) · [List or inspect](#get-apiscannerjobs-and-get-apiscannerjobsid) · [Edit](#patch-apiscannerjobsid) · [Pause, resume or cancel](#post-apiscannerjobsidpause-resume-cancel) · [Delete](#delete-apiscannerjobsid) |
| Follow a sweep | [Hits](#get-apiscannerjobsidhits) · [Progress fields](#sweep-progress) · [Scanner events](#scanner-channel) |
| Check a frequency | [Stored results](#get-apiidentify) · [Identify live](#post-apiscanneridentify) · [Trial outcomes](#identify-trial-outcomes) · [ADS-B anchors](#ads-b-discovery-anchors) |
| Inspect a discovery | [Search](#get-apiscannerdiscoveries) · [Detail](#get-apiscannerdiscoveriesid) · [Observations](#get-apiscannerdiscoveriesidobservations) · [Coverage](#discovery-coverage) · [Proof](#scanner-evidence-and-activity) |
| Act on a discovery | [Listen](#post-apiscannerdiscoveriesidlisten) · [Label, keep or ignore](#patch-apiscannerdiscoveriesid) · [Delete](#delete-apiscannerdiscoveriesid) |
| Retrieve files | [Recordings](#get-apiscannerrecordingsrecordingid) · [PSD and IQ evidence](#get-apiscannerdiscoveriesidevidencepsd-and-evidenceiq) · [Burst captures](#get-apiscannercaptures) |

#### GET /api/scanner

When present, `historyRecovery` is the UUID of an incomplete history recovery.
Earlier recordings are protected from cleanup. New recordings use a separate
quota. Check the [recovery instructions](SCANNER.md#recovering-history)
before accepting a recovered history.

`retentionPaused: true` means saved scanner settings are unreadable. Automatic
age and size limits pause for existing data. The configured disk reserve still
applies. Restore `settings.json` and restart, or PATCH all eight runtime
`storage` fields together. This replaces the overrides and preserves the
original file alongside them. Partial settings changes return 503 while paused.

`"stateIssue": "state-unreadable"` means the scanner could not read the
snapshot or journal completely or could not secure a recovery copy.
Saved edits and discovery requests return
503 with that code. Spectrum, listening, live decoding and Activity remain
available. Restore access or free disk space and restart with the same state directory.

A successful response includes `"stateIssue": "state-too-new"` when a newer WaveKit
saved the state. This takes precedence over `enabled`, which still reports the configuration.
No scans or recordings start. Spectrum, tuning and live listening remain available.
Compatible settings, jobs and discoveries can still be read. An incompatible store, a read
that requires writable initialization (including IQ captures), or an edit to saved state
returns HTTP 503 with `code` set to `state-too-new` and a human-readable `message`.
If the core cannot read or publish the marker, it uses `state-marker-unavailable` for both
`stateIssue` and the 503 code. In either case unavailable jobs have `jobs.active` and
`jobs.total` set to `null`. Compatible saved trials remain visible in discovery detail.
[Recovery instructions](DOCKER-RUNTIME.md#when-wavekit-says-a-newer-version-saved-the-state).

```bash
curl http://localhost:9000/api/scanner
```

**Response** (`ScannerStatus`):

```json
{
	"enabled": true,
	"channelizerAvailable": false,
	"engines": [
		{
			"sourceId": "rtl",
			"state": "running",
			"rbwHz": 1000,
			"fftSize": 2048,
			"kByRange": [
				{
					"startHz": 445200000,
					"endHz": 446800000,
					"k": 9.2,
					"faPerMhzMin": 0.8
				}
			],
			"floorDbfs": -92.5,
			"floorOccupied": false,
			"overload": false,
			"settleMode": "marker",
			"settleMs": 41,
			"settleMeasured": true,
			"markerSupported": true,
			"stuckTestMode": false,
			"staleAfterSettle": 0,
			"blankedFrames": 3,
			"broadbandRfi": null,
			"passive": { "enabled": true },
			"frequencyError": { "hz": -310, "ppm": -0.7, "discoveries": 6 }
		}
	],
	"budgets": {
		"cpuBudgetCores": 1,
		"cpuCoresInUse": 0.75,
		"maxProbes": { "offset": 1, "channel": 4 },
		"probesInUse": { "offset": 1, "channel": 0 }
	},
	"cpuGuard": { "percent": 41.5, "limitPercent": 90, "source": "os" },
	"disk": "ok",
	"folders": {
		"reattached": 0,
		"unresolved": 1,
		"unresolvedBy": { "noAlias": 1, "aliasWithoutOwner": 0 }
	},
	"stateBackup": {
		"outcome": "none",
		"reason": "same-format",
		"toFormat": "f1-h3-r1"
	},
	"jobs": { "active": 2, "total": 5 }
}
```

`budgets.cpuCoresInUse` is the core estimate admission uses: 0.08 per spectrum engine, each
running probe's cost, and the cores held by analog recordings and analog trials. Identify,
job probes, recordings and analog trials share this one budget: each is admitted only while
the estimate plus its own cost stays within `cpuBudgetCores`, so the estimate never exceeds it.
Identify never stops a recording, neither a wideband recording nor a job probe holding a
recorded voice call, and stops other job probes only when stopping them makes room for its own
probe (when recordings, analog trials and held calls alone leave no room, job probes keep
running and identify's trials end `skipped-budget`). The cores freed by a job probe identify
stopped stay held for identify against new recordings and analog trials until its probe
starts: one is refused only when it would leave identify no room once the probes it may stop
are gone. Holds are pool-wide, at most 8 s from the first stop whatever identifies follow,
then none for the next 8 s, so a recording waits on them at most 8 s in any 16 s (job probes
ignore them; in those 8 s identify may still stop a job probe and a recording may take the
freed cores). A recording that would not fit beside a running identify probe, or would take
those held cores, waits for the next snapshot and starts late, so its start may be `cut`.

`folders` (absent from older cores and before the scanner state loaded) counts what the
start did with recording and evidence folders that no discovery owned: `reattached` folders
were given back to the discovery they were merged into (found from the journal's merge alias
listings, then from the observations listing their recordings), and `unresolved` folders
could not be traced and stay on disk, kept by every retention pass. `unresolvedBy` splits
them: `noAlias`, no merge alias names the folder; `aliasWithoutOwner`, its alias chain ends at
no live discovery (either way no observation listing its recordings named a single owner).
Nothing is moved or deleted. One info line at startup carries the same counts.

`stateBackup` reports this start's [pre-migration backup](engineering/scanner-rules.md#upgrade-and-rollback).
It is absent on older cores and when a newer state or a marker read error prevents the check.
All outcomes include `toFormat`. All except `none` include `fromFormat`.

| `outcome` | Meaning |
| --- | --- |
| `none` | No copy needed. The `reason` is `same-format` or `fresh`. |
| `pending` | The startup check or copy is still running. The source format may be `unknown` during inspection. Check again for the final outcome. |
| `taken` | The copy finished. The `path` points to the retained backup relative to `scanner.storage.dir`. |
| `skipped` | The check or copy could not finish. The `reason` is `unreadable` (including unknown inventory or receipts), `low-disk`, `disk-unknown`, `too-many-files` or `copy-failed` (including missing source files or sync errors). |

An `unverified: true` flag means at least one unverified folder remains, including
a backup left without a receipt by an older cleanup.
It can appear alongside a complete copy. The `path` on `taken` always identifies a
complete backup. Preserve the originals and avoid using partials for recovery.

Startup logs history preparation after five seconds and continues automatically on success.
If the check or copy fails or makes no progress for ten seconds, `stateIssue` is `state-marker-unavailable`. Saved changes
and deletes return 503. Listening remains available. Restart after the copy completes or
after fixing the reported problem. A restart either takes a fresh copy from the old
format or finishes publishing a verified copy if the marker has already changed.

`recordingsQuota` is present only while the last retention pass left the recordings quota
(`storage.maxRecordingsMb`) without room for the next analog recording after removing every file
its rules allow, so everything left is protected (kept, held by a kept discovery, with an owner
the scanner cannot resolve, or, for a recording outside analog operations, written in the last
10 s; analog recordings have no such recent hold, so the newest analog file goes when nothing
else is removable) and quota retention frees nothing. That room is two full recordings
(3,872,856 B), so it can show while `usedBytes` is still just under `capBytes`. It is also the
point where retention starts; a pass then removes oldest first until the larger of eight full
recordings (15,491,424 B) and 2 % of `capBytes`, at most a quarter of `capBytes`, is free
(the quarter applies below 61,965,696 B, about 59.1 MiB; below 15,491,424 B a quarter is under
the two-recording trigger and the pass stops at the trigger instead), so it never shows for a
store that is only between those two. Before the analog inventory is ready, a pass trims the
other recordings only to `capBytes` itself. While recordings are in flight their reserved space counts too, so
retention may clear up to about n more reservations below that target with n recordings in
flight (n ≤ 8: about 15.5 MB).
A shortfall that recordings admitted or finished during the pass created while removable files
are left does not show it; another pass runs within 30 s instead.
`overBytes` is what retention would have to free for the next recording: `usedBytes` plus the
space reserved by recordings in flight plus that room, less `capBytes` (cores before 2026-11-23:
`usedBytes - capBytes`):
`{ "state": "exceeded", "reason": "storage-cap", "capBytes": 536870912, "usedBytes": 601882624, "overBytes": 68884568 }`.
Meanwhile new analog recordings are refused with the receipt error `storage-cap`, each after
removing what became removable itself: an analog admission short of room removes up to 8
removable finished analog recordings (never digital voice, probe or other recordings), noise-like
first, then other, then voice-like, under retention's rules and the operator's Keep as it is at
that moment, and none before the first retention pass after a start. The receipt error stays
`storage-cap` whatever the store's reason: `no-removable` (none was left), `evict-failed` (one
failed to go), `insufficient` (8 were not enough) or `raced` (the files it removed freed what it
was short of, but recordings in flight took that room before its second check). Other writes stop
only at the free-disk threshold (`disk-low`). A recording being written holds only its own files,
not its discovery's older ones. It is absent within the quota and from older
cores. One warning line names `storage-cap` with the same numbers when it starts, and one info
line when it clears.

`analogTrials` counts the scanner's analog trial refusals since the core started, the totals
behind the rate-limited "Analog trial refused" log line:
`{ "refused": { "gate-pending": 12, "capture-busy": 2 }, "gateNeverPassedTracks": 3 }`.
`refused` keys are closed reason codes (`ANALOG_TRIAL_REFUSALS` in `@wavekit/api-types`): `edge`,
`deferred-full`, `capture-<refusal>` (`disabled`, `unavailable`, `not-protected`, `rate-limited`,
`busy`, `full`, `epoch-changed`, `invalid`), `capture-preroll-expired`, `capture-gone`,
`deferred-ttl`, `observation-ended`, `lockout`, `gate-pending`, `gate-below`, `not-allowed`,
`no-discovery`, `spur-image`, `out-of-window`, `runner-unavailable`, `attempted`,
`discovery-owned` and `capacity`; a reason never seen is absent. `gateNeverPassedTracks` counts
each gated track inside a job's ranges that closed without ever passing the channel gate, once at its close. Absent
from older cores.

`analogOperations` is present while incomplete analog recording operation folders that hold no
recording (crash leftovers) are held in `.analog-operations/.set-aside/`:
`{ "setAside": 1, "lastReason": "missing-intent" }`. Every inventory scan (for example at
start and before each new recording is admitted) moves such folders there. `setAside` counts
the folders held now (at most 32 provably empty ones are kept, the oldest deleted past that; a folder that
cannot be proven empty is kept and counted too), and `lastReason` is `staging-residue`,
`missing-intent` or `invalid-intent` for the last one moved since the start (absent when none
was). The field stays as long as entries are held, across restarts; to clear it, stop the core,
check the entries under `.analog-operations/.set-aside/` (each should hold only `intent.json` or
`intent.tmp`), delete them and start again. Recordings and the scanner stay available meanwhile.
Absent from older cores.

`blankedFrames` counts frames blanked as broadband impulses;
`broadbandRfi` is `{ periodMs }` while periodic broadband RFI is active.
`overloadHint` is present only while the gain mode is manual and at least 5 % of frames
(and at least 50) were blanked over the last ~30 s at the current gain:
`{ "reason": "front end may be overloaded at this gain", "gain": 496, "blankedPercent": 7.5 }`
(`gain` in tenths of a dB). It is a hint, not a measurement; absent in AGC, when the gain
is unknown, and from older cores.
`passive.reasonCode` is why the cost guard holds passive scanning off, as a closed code
(`passive-cost` what passive adds to a shared engine, `engine-cost` the whole engine,
`measuring-baseline` a one-minute baseline window, `unknown`; in `GET /api/enums`), with
`passive.disabledAt` when the guard turned it off for cost; both are gone once it is back.
`passive.disabledReason` explains a passive job switched off by the cost rule
(for example `engine-cpu 31 % of a core`).
`lastPassiveStartFailure` (`{ code, at }`) says why the passive job last failed to start;
the next successful start removes it. `lastLeaseRefusal` (`{ kind, code, at, holderJobId? }`)
is the last lease step the core tried on its own and was refused: `kind` is `arbitration`
(picking the next holder failed), `hand-back` (a preempted job did not take the lease back) or
`boot-resume` (a job could not resume after a restart). The next refusal replaces it, and nothing
else clears it, so read `at`. `code` comes from a fixed list of the scanner, spectrum and tuner
codes those steps raise, `UNKNOWN` for anything else, never an error's text. The core keeps one of
each per source, for at most 64 sources. A `hand-back` with `SCANNER_HOLD_FAILED` means the
scanner could not suspend the source's decoders. The refusal remains visible even if a retry succeeds.

`recorder` (`ScannerRecorderStatus`, absent from older cores) shows the analog voice
recorder: `sessions` (one per channel being demodulated: `sourceId`, `observationId`,
`discoveryId` or null, `state` `shadow`/`classed`/`voiced`, `writing` when a WAV is open,
`backlogMs` how far the demodulator is behind the air), `parked` (retune-ended recordings
waiting for their close), `recent` (the last 64 decisions about recordings: a start, class,
voice, eviction, final decision, or the refusal or discard that ended one; newest last, each
`code`, `at`, `sourceId`, `observationId`, `discoveryId`), `recentRefusals` (the last 32
snapshot refusals, observations refused before any recording started for them, kept apart so
they never push a recording's decisions out of `recent`; same fields; absent from older cores,
whose `recent` held both), `counts` (decisions per code since the core started, refusals
included: a snapshot refusal counts once per observation and code, so an observation refused for
slots on 10 snapshots counts 1 under `refused:slots`, and 1 more under `refused:cpu` if it is
later refused for CPU), `refusalAttempts` (every refused snapshot per code, retries included;
absent from older cores) and `logsSuppressed` (recording decision log lines left out by the 20-a-minute info
log limit; snapshot refusals are logged at debug, outside it). `copies` (absent from older cores)
holds copy (ghost) detection's counters since the core started
([copy detection](engineering/scanner-rules.md#copies-ghosts)): `copyCompared`
(envelope comparisons run), `copyMarked` (copy sidecars asked to be written), `copySameAudioNoEvidence`
(same audio, but the weaker file had no evidence of its own: nothing marked), `copyIneligible` (a
file too flat or unvoiced to compare), `copyMultiRoot` (a file matched more than one original:
attached to the strongest), `copyUnlinked` (copies shown again), `copyRingOverflow`,
`copyQueueDropped` and `copyTrackSpansDropped` (bounds reached), `copyWriteSkipped` (copy marks the
store skipped or failed to write: the file went back to its previous state) and `copyComparisonMsMax` (the
slowest comparison, ms). `voiceProof` (absent from older cores) counts voice proofs since the
core started ([voice proof](engineering/scanner-rules.md#voice-proof)): `voiceProofCreated`
(discoveries a recording's own voice created), `voiceProofBound` (proofs that found the observation
already had one) and `voiceProofRefused` (refusals per reason, listed in `VOICE_PROOF_REFUSALS`;
reasons never seen are absent). The codes are listed in
`SCANNER_RECORDER_DECISIONS` and explained in
[recorder decisions](engineering/scanner-rules.md#recorder-decisions). Newer cores add the
snapshot refusal `refused:close-only` (an observation classed `analog-fm` only by the snapshot
that closed its track, while no recording ran for it) and the discards `discarded:known-non-voice`
(a shadow on a channel with a recent pager or data decode that its own audio never classed) and
`discarded:late-non-voice` (a finished or held file whose own signal a decode proved not voice
after it ended) and `discarded:not-speech` (a finished file on a channel with a strong or decode-backed digital
prior whose audio clearly measures as no speech, or a file of a channel whose analog trials ran 10
times and never heard voice whose audio shows no speech at all) and `discarded:noise` (a finished
file whose audio measures as open-squelch noise or data buzz in every window, with no carrier
quieting between words; `scanner.admission.enabled`, on by default), so a client should show an unknown code as it is rather than reject it. `discarded:unclassed` also ends a file of a recording classed
only by its own audio when the whole file no longer holds that class at its end. `evicted`
means the recording's slot went to another track: to a track classed `analog-fm`, or, for a
recording classed only by its own audio past its hold, to any waiting track; such a recording
keeps its file so far, which then ends with its own `finalized` or `discarded:unclassed`. A
recording not classed yet also ends `evicted`, nothing kept, when a waiting track takes the slot
of a shadow whose own audio can no longer class it or whose observation already ended
unclassed in an earlier visit.

Recorder decisions optionally include `receipt` with `outcome` (`finalized`,
`aborted` or `failed`), `errorCode` (a whitelisted store error code or null)
only. Allowed codes: `admission-denied`, `disk-unavailable`, `disk-low`,
`storage-cap`, `write-failed`, `close-failed`, `header-invalid`, `rename-failed`,
`metadata-failed`, `cleanup-failed`, `recovery-incomplete`, `invalid-binding`,
and `recovery-ambiguous`. Non-finalized receipts retain the `discarded:aborted`
decision code; the receipt distinguishes a cancellation from a store failure.
Newer cores add the closed `cutReason` (one of `SCANNER_RECORDER_CUTS`, the end the store
operation was given) and `failure` (one of `SCANNER_RECORDER_FAILURES`, which check refused it,
or null), so a discarded recording's cause can be read without the log.
The rate-limited decision log also includes the operation ID; it is never exposed
in the API because a recording alias can be derived from it.

Newer cores add `unclean` (`ScannerRecorderFlagDetail`) to the decisions of a recording one of
whose snapshots was unclean, and to a `refused:unclean` snapshot refusal: `flag` (one of
`SCANNER_RECORDER_FLAGS`: `spur`, `iq-image`, `edge`, `truncated`, `wide`, `tuning`),
`raisedBy` (one of `SCANNER_RECORDER_FLAG_SOURCES`: `snapshot`, an update of the recording's
own track; `joined`, another track merged into the recording; `close`, a closing snapshot),
`atMs` (ms of signal from the recording's onset to that snapshot's end), `flagged` and
`snapshots` (unclean snapshots and all snapshots of the recording so far) and `kept` (true: a
late spur or IQ-image flag, or a wide reading past 25 kHz, on fewer than half of the snapshots
of a classed, voiced recording, or a wide reading up to 25 kHz on any share of them, before or
after the class and voice, the recording's first snapshot included; its files are written without
tone evidence; false: the flag ended the recording). Absent on
older cores and when every snapshot was clean. A recording's tone evidence is published once it
has ended and all its files are written, and only when none of its snapshots was unclean.

```json
"recorder": {
	"sessions": [
		{
			"sourceId": "rtl",
			"observationId": "01m6g3…",
			"discoveryId": "d_01m6g3…",
			"state": "voiced",
			"writing": true,
			"backlogMs": 40
		}
	],
	"parked": 0,
	"recent": [
		{
			"code": "started",
			"at": "2026-01-15T12:00:05.600Z",
			"sourceId": "rtl",
			"observationId": "01m6g3…",
			"discoveryId": "d_01m6g3…"
		}
	],
	"recentRefusals": [
		{
			"code": "refused:cpu",
			"at": "2026-01-15T12:00:05.300Z",
			"sourceId": "rtl",
			"observationId": "01m6g3…",
			"discoveryId": "d_01m6g3…"
		}
	],
	"counts": { "refused:cpu": 1, "started": 1, "voiced": 1 },
	"refusalAttempts": { "refused:cpu": 6 },
	"logsSuppressed": 0,
	"voiceProof": {
		"voiceProofCreated": 1,
		"voiceProofBound": 0,
		"voiceProofRefused": { "local-contrast": 1 }
	}
}
```

**Passive cost rule.** The limit is `scanner.passive.maxEngineUtilization`
(config only, 0.05 to 1; absent means 0.25 of one core, the earlier fixed value;
not a settings PATCH key). The first check runs 60 s after the source's spectrum
engine opened; after it the guard re-checks every 300 s
(`PASSIVE_COST_RECHECK_MS`). Each check measures the engine worker's utilization
over the window since the previous check of the same engine and worker (the first
check, or a replaced worker, uses the worker's life so far), not the engine's whole
life. An enabled source above the limit is disabled (warn log, as before); a
disabled source at or below `limit × 0.8` is enabled again (info log
`Passive scanning re-enabled: spectrum engine within budget`, passive job
rebuilt, `disabledReason` cleared). An unknown reading changes nothing and is not
counted as a check. A source disabled by the guard whose engine then closed (no job
or display holds it) gets probation 15 min (`PASSIVE_PROBATION_MS`, 3 × 300 s)
after it was disabled: passive is re-enabled (info log), the engine opens again and
the usual first check judges it. A host with headroom therefore gets passive back
within one recheck (5 min) while a display keeps the engine open, else at the next
probation; a host that stays too slow switches at most once per check.

```yaml
scanner:
  passive:
    maxEngineUtilization: 0.4
```

#### GET /api/scanner/settings

```bash
curl http://localhost:9000/api/scanner/settings
```

**Response** (`ScannerSettingsView`, abridged):

```json
{
	"effective": {
		"enabled": true,
		"cpuBudgetCores": 0.5,
		"maxProbes": { "offset": 1, "channel": 4 },
		"detection": { "integrationMs": 50, "sensitivity": "normal" },
		"ws": {
			"maxMessagesPerSecond": 10,
			"spectrumHz": 10,
			"spectrumBins": 512,
			"spectrumSummaryBins": 2048,
			"spectrumMaxProfiles": 4
		}
	},
	"passiveBySource": { "rtl": true, "rtl-dedicated": false },
	"provenance": {
		"cpuBudgetCores": "runtime",
		"detection.integrationMs": "default",
		"storage.dir": "config",
		"passiveBySource.rtl": "default",
		"passiveBySource.rtl-dedicated": "runtime"
	},
	"bounds": {
		"cpuBudgetCores": { "type": "number", "min": 0.1, "max": 64 },
		"detection.sensitivity": {
			"type": "string",
			"enum": ["low", "normal", "high"]
		},
		"passive.<sourceId>": { "type": "boolean" }
	}
}
```

`provenance` is keyed by the dotted leaf path; its values are `config` (set in
the config file or env), `runtime` (a PATCH, persisted in `settings.json`) and
`default`. Per-source passive is keyed `passiveBySource.<sourceId>` in
`provenance`, but `passive.<sourceId>` in `bounds` and in the PATCH body.

#### PATCH /api/scanner/settings

To accept recovered history, send only `{"acceptRecoveredHistory":"<UUID>"}`
using the current `historyRecovery` from scanner status. A stale or missing
incident returns 409. On success the response is the settings view.
The action releases earlier files for normal cleanup and does not change
settings. A regular settings save cannot release protected history.

Runtime-safe keys only: `passive` per source, `cpuBudgetCores`, `maxProbes`,
`detection.integrationMs` / `sensitivity` / `faTargetPerMhzMin` /
`hysteresisDb` / `minSurfaceBlocks`, the `storage` caps (not `dir`) and
`ws.maxMessagesPerSecond` / `spectrumHz` / `spectrumBins`. The config-only
`ws.spectrumSummaryBins` and `ws.spectrumMaxProfiles` are rejected. The body
is merged into the persisted overrides; the response is the new settings view.

```bash
curl -X PATCH http://localhost:9000/api/scanner/settings \
  -H 'Content-Type: application/json' \
  -d '{"passive": {"rtl-dedicated": false}, "cpuBudgetCores": 0.5}'
```

**400** for an unknown key or a value out of bounds, naming the field and
what it accepts ([validation errors](#validation-errors)):

```json
{
	"error": "ValidationError",
	"code": "VALIDATION_ERROR",
	"message": "Invalid request body: cpuBudgetCores: number (0.1 to 64)",
	"fields": [{ "field": "cpuBudgetCores", "expected": "number (0.1 to 64)" }]
}
```

`500 SCANNER_SETTINGS_WRITE_FAILED`: `settings.json` could not be written;
nothing changed. `503 SCANNER_STATE_UNAVAILABLE`: the scanner could not read
its persisted jobs and settings at boot, so it refuses settings changes (and
sweeps) for this run rather than overwrite them.

#### GET /api/scanner/bandplans

The effective scanner bandplans: the built-in plans of the enabled built-in packs
in the band-plan stack, without hidden bands (see [Band plans](#band-plans) and
[scanner band plans](engineering/scanner-rules.md#presets-and-bandplans)). Under the default stack this is
the built-in list for the effective region.

```bash
curl http://localhost:9000/api/scanner/bandplans
```

```json
[
	{
		"id": "pmr446",
		"region": "EU",
		"name": "PMR446",
		"ranges": [
			{
				"startHz": 446000000,
				"endHz": 446200000,
				"rasters": [{ "spacingHz": 12500, "firstChannelHz": 446006250 }],
				"obwHz": [9000, 11000],
				"protocols": ["analog-fm", "dmr", "dpmr"],
				"bandplanId": "pmr446"
			}
		]
	}
]
```

#### POST /api/scanner/plan

Pure preview of a job spec (no side effects): the normalised spec with
`provenance` per field (`operator`, `bandplan`, `measured`, `config`,
`default`), the hop plan, `sweepPeriodMs`, probability of intercept per hop,
CPU/disk estimates, the impact and `issues` (`severity` `error` or
`warning`). Same body as `POST /api/scanner/jobs`.

On both routes `protocols` is optional. Absent, the job uses the protocols of its
ranges (`spec.provenance.protocols` is `bandplan`); with none there either, or with an
empty list, every protocol is a candidate and `spec.protocols` is `[]` (provenance
`default`, or `operator` for an explicit empty list). A value outside
[`GET /api/enums`](#get-apienums) `scanner.protocols` is a 400 listing the accepted
values, and so is a top-level field the job spec does not name, such as `protocol`.

```bash
curl -X POST http://localhost:9000/api/scanner/plan \
  -H 'Content-Type: application/json' \
  -d '{"mode": "sweep", "bandplans": ["uhf-land-mobile"]}'
```

```json
{
	"spec": {
		"sourceId": "rtl",
		"mode": "sweep",
		"fftSize": 2048,
		"dwellMs": 185,
		"provenance": { "ranges": "bandplan", "fftSize": "default" }
	},
	"plan": {
		"hops": [
			{
				"index": 0,
				"centreHz": 400819200,
				"covered": { "startHz": 400000000, "endHz": 401638400 },
				"channelCount": 131,
				"dcAdjacentChannelsHz": [],
				"excluded": [],
				"dcMinEdgeHz": 1500
			}
		],
		"usableHalfSpanHz": 819200,
		"dcGuardHz": 1500,
		"ppmMarginHz": 940
	},
	"sweepPeriodMs": 8140,
	"poi": [{ "hopIndex": 0, "detection": 0.61, "decode": 0.17 }],
	"estimates": { "cpuCores": 0.75, "diskMbPerHour": 57.6, "probes": 1 },
	"impact": {
		"liveAudioClients": 0,
		"digitalVoiceListeners": 0,
		"runningDecoders": ["dsd-fme"],
		"pinnedDecoders": [],
		"scannerJobs": [],
		"unrestorable": []
	},
	"issues": [
		{
			"code": "poi-low",
			"severity": "warning",
			"message": "detection POI below 50 % for a 5000 ms transmission",
			"details": { "hops": [3, 4, 17], "txDurationHintMs": 5000 }
		}
	]
}
```

Sweep plans skip locked-out discoveries ("Ignore skips sweeps"). A
discovery with `operator.lockout` heard on the spec's source adds a runtime
exclusion `[centre − w/2, centre + w/2]`, w = max(the discovery's bandwidth,
the narrowest raster step there, 1 kHz), clipped to the enabled ranges. The
preview lists them as `lockoutExclusions: [{ discoveryId, startHz, endHz,
applied }]`, lowest first. At most 256 apply; the rest have `applied: false`.
When applying them would leave no hop, none applies and all have
`applied: false`. The key is absent for in-window plans and when no lockout
falls inside the ranges. Lockout exclusions are never written into the spec.

Plans also say which parts of the ranges decoders elsewhere already decode
([spec](specs/web-gaps-6/requirements.md)): `decodedElsewhere: [{ startHz, endHz, sourceId, decoderIds, applied }]`.
A decoder counts only when its own state proves the coverage (fail closed):
it is running, healthy (`running` or `idle`), not suspended, configured (scanner
probes never count) and on a different source than the job (a job retunes its
own source, so those decoders lose their coverage while it scans). A decoder on
a WaveKit source needs an `in-band` band verdict with a known capture centre
`c` and window half-width `w`: each target `t` within the window covers
`[t − 6 250, t + 6 250]` clipped to `[c − w, c + w]`, and each band range is
clipped to the window. External-input decoders (`sourceId: null`) would cover
their targets only with a `configured`, `protocol` or `override` band basis;
today's band check reports external inputs as `unknown`, so they never
contribute. Entries are clipped to the enabled ranges, merged per `sourceId`
(touching intervals merge, decoder ids are sorted and unique) and sorted by
`startHz`, then `sourceId` (null last). At most 64 decoders, 32 targets plus
ranges per decoder and 256 entries are examined or reported; past a bound the
plan gets one `decoded-elsewhere-truncated` warning, only when some entry is
reported. The key is absent when nothing is covered.

`skipDecodedElsewhere: true` (sweep jobs, optional, live-editable) applies the
entries as exclusions after the lockouts (lockouts keep their own rule and are
never dropped for them). If that would leave no hop, none applies (all
`applied: false`) and the plan gets one `decoded-elsewhere-not-applied`
warning. In-window jobs report the entries but never apply them. Without the
flag the hops are exactly today's. Coverage is read when a plan is computed
(preview, create, PATCH, restore and the lockout replans). It is also read
after decoder changes (this replaces the 2026-10-16 "plan-time only" rule). Each
decoder change triggers a refresh: created, started, stopped, error,
restarting, max-restarts, removed, health or status change. The refresh runs
2 s after the last change, at most once per 30 s, and no later than 30 s after
the first pending change. A decoder that keeps flapping cannot postpone it
forever. A refresh compares a fingerprint of the fields the trust rule reads,
so an unchanged view does nothing. Otherwise every live sweep job is replanned
through the lockout path: `scanner:job` is sent only when a job's list
changed, and hops change only for a job with `skipDecodedElsewhere`. A
throwing view counts as no coverage.

Band-plan skips: `skipBandPlanSkips: true` (optional, absent = false,
live-editable) turns the band-plan bands marked `skip` into exclusions of a
sweep plan. The sources are the resolved band-plan view: the operator layer
and every enabled pack, built-in or imported. Each band whose effective
`skip` is set contributes its resolved segments (the parts no higher layer
names); hidden or shadowed parts contribute nothing. At most 1 024 segments
are examined, in view order. Plans list them as `bandPlanSkips: [{ startHz,
endHz, bandKeys, applied }]`: clipped to the enabled ranges, merged
(overlapping or touching become one, `bandKeys` sorted and unique), sorted by
`startHz`, at most 256. Jobs carry the same key, runtime only, like
`lockoutExclusions`. Sweep and in-window plans both report the entries; only
sweep jobs with the flag apply them. They apply after the lockouts and before
decoded-elsewhere ranges. If applying them would leave no hop, none applies
(all `applied: false`) and the plan gets one `bandplan-skips-not-applied`
warning. Past a bound, the plan gets one `bandplan-skips-truncated` warning,
only when some entry is reported. The key is absent when there is no entry.
Without the flag the hops are exactly today's. A missing or throwing band-plan
view yields no entries. Skips are read only when a plan is computed (preview,
create, PATCH, restore, replans). A band-plan edit never replans a running
job, so a new skip applies at the job's next plan.

#### POST /api/scanner/jobs

Creates a job (`ScanJobSpec`, every field optional; defaults in
[job fields](engineering/scanner-rules.md#jobs)). Two shorthands are converted before planning:

- a range `{startHz, endHz, spacingHz, firstChannelHz?}` becomes one raster
  `{spacingHz, firstChannelHz}`, with `firstChannelHz` defaulting to
  `startHz + spacingHz / 2`;
- an exclusion `{frequencyHz, widthHz}` becomes
  `{startHz: frequencyHz − widthHz / 2, endHz: frequencyHz + widthHz / 2}`.

A range may also carry these optional fields. All of them can be changed while the
job runs (see PATCH):

- `enabled` (boolean, absent = enabled): `false` keeps the range in the job at the
  same index but it is not planned, swept, masked or used for protocol matching.
  If every range is disabled, the preview fails with `range-empty`.
- `name` (1 to 100 characters): an operator label.
- `dwellMs` (10 to 600000): the dwell of every hop that overlaps the range. A hop
  overlapping several enabled ranges takes the longest of their dwells, counting a
  range without one at the job's `dwellMs`. Such hops carry `hop.dwellMs` in the
  plan; hops without it use the job's `dwellMs`.
- `sensitivity` (`low`, `normal`, `high`): the CFAR false-alarm target inside this
  range. Integration time stays job-level. Without it the job's sensitivity applies.

`signalsOnly: true` (discover jobs) finds and classifies signals but requests no
decoder trials of the job's own. Discoveries, captures and evidence from ambient
decoders or other jobs are unchanged. A monitor job with `signalsOnly` gets the
error issue `signals-only-unsupported`. The key appears in `spec` only when the
operator set it.

```bash
curl -X POST http://localhost:9000/api/scanner/jobs \
  -H 'Content-Type: application/json' \
  -d '{"ranges": [{"startHz": 446000000, "endHz": 446200000, "spacingHz": 12500}], "exclusions": [{"frequencyHz": 446006250, "widthHz": 12500}], "protocols": ["dmr"]}'
```

**201**: the `ScanJob` (see the job detail below).

**400** `SCANNER_PLAN_INVALID` when the preview has errors. `fields` names the
job field each error asks you to change. In an error answer every issue carries
the fixed message of its `code` and no `details` (except `range-locked`, below),
so it never repeats a range edge, bandplan id or name you sent;
`POST /api/scanner/plan` returns the fuller issues of a preview.

```json
{
	"error": "ScannerApiError",
	"code": "SCANNER_PLAN_INVALID",
	"message": "The job spec has errors; ranges: at least one range or bandplan; each range with startHz > 0 and endHz > startHz, Hz",
	"fields": [
		{
			"field": "ranges",
			"expected": "at least one range or bandplan; each range with startHz > 0 and endHz > startHz, Hz"
		}
	],
	"details": {
		"issues": [
			{
				"code": "range-empty",
				"severity": "error",
				"message": "a range is empty or inverted, or the sweep has no range"
			}
		]
	}
}
```

**409** `SCANNER_TAKEOVER_REQUIRED`: the sweep would disturb other consumers.
Resend with `"takeover": true` to consent.

```json
{
	"error": "ScannerApiError",
	"code": "SCANNER_TAKEOVER_REQUIRED",
	"message": "This sweep disturbs other consumers; resend with takeover",
	"details": {
		"impact": {
			"liveAudioClients": 1,
			"digitalVoiceListeners": 0,
			"runningDecoders": ["dsd-fme"],
			"pinnedDecoders": [],
			"scannerJobs": [],
			"unrestorable": []
		}
	}
}
```

Other answers: 409 `SCANNER_SOURCE_BUSY` (a relay client controls the tuner,
another job holds the lease, or the lease is "releasing" or in "recovery
pending"; the detail is in `message`; every one carries `details.reason`, see
the error table, plus `details.holderJobId` when a job holds the source, or
`details.issues` from the preview), 409
`SCANNER_NO_TUNER_CONTROL` (the source has no rtl_tcp tuner control), 400
`SCANNER_MONITOR_UNAVAILABLE` (`kind: "monitor"`, listen-scan needs the
channelizer; `fields` names `kind`), 400 `SCANNER_IDENTIFY_VIA_JOBS` (`kind: "identify"`; use
`/identify`), 503 `SCANNER_DISABLED`, 503 `SCANNER_STATE_UNAVAILABLE` (sweeps
only).

#### GET /api/scanner/jobs and GET /api/scanner/jobs/:id

`GET /api/scanner/jobs?view=compact` lists one small row per job (`ScanJobCompact`), without the
plan, progress or probes: `id`, `name` (null when unnamed), `kind`, `state`, `reason` (null when the
job has none), `sourceId` and `updatedAt`. A full job carries its whole plan, about 160 bytes per
hop; a compact row is about 165 bytes. `view=full` is the default.

A compact row tells you whether a job is still going, not how far it got. It has no progress on
purpose: only the running driver knows the hop, and a row reads the stored job alone, so that a poll
costs nothing per job. For sweep progress read `progress` on `GET /api/scanner/jobs/:id`
(`sweepIndex`, `hopIndex`, `hopCount`, `coverage`, `counts`).

`impact` is what the job would disturb as last reported: set at creation, and again when a resume is refused or an auto-resume finds it grew. `consentedImpact` is what the operator agreed to, with `takeover: true` at creation or on a resume, and null when no consent was given. A job auto-resumes only while its current impact fits `consentedImpact`.

```bash
curl http://localhost:9000/api/scanner/jobs/j_01JA2T6Q4M3XZ8R6V5W2NKD7QH
```

**Response** (`ScanJob`, abridged; the list returns an array of these):

```json
{
	"id": "j_01JA2T6Q4M3XZ8R6V5W2NKD7QH",
	"name": null,
	"state": "holding",
	"passive": false,
	"spec": {
		"sourceId": "rtl",
		"mode": "sweep",
		"kind": "discover",
		"priority": 50
	},
	"plan": {
		"hops": [],
		"usableHalfSpanHz": 819200,
		"dcGuardHz": 1500,
		"ppmMarginHz": 940
	},
	"issues": [],
	"impact": {
		"liveAudioClients": 0,
		"digitalVoiceListeners": 0,
		"runningDecoders": [],
		"pinnedDecoders": [],
		"scannerJobs": [],
		"unrestorable": []
	},
	"unrestorable": [],
	"progress": {
		"sweepIndex": 3,
		"hopIndex": 17,
		"hopCount": 44,
		"sweepPeriodMs": 8420,
		"coverage": 0.94,
		"holdingOn": "t-41",
		"settleMode": "marker",
		"probes": [
			{
				"probeId": "scan-t6q4m3x-dmr-1",
				"decoderId": "scan-t6q4m3x-dmr-1",
				"trackId": "t-41",
				"targetHz": 446056250,
				"protocol": "dmr",
				"transport": "offset",
				"state": "confirming",
				"startedAt": "2026-10-10T14:02:11.120Z"
			}
		],
		"counts": {
			"observations": 120,
			"transients": 4,
			"discoveries": {
				"activity": 5,
				"candidate": 3,
				"classified": 0,
				"decoded": 2
			}
		}
	},
	"createdAt": "2026-10-10T13:55:00.000Z",
	"updatedAt": "2026-10-10T14:02:11.120Z",
	"startedAt": "2026-10-10T13:55:00.400Z"
}
```

`reason` is set while `paused` (`operator`, `preempted-operator`,
`preempted-relay`, `preempted-job`, `source-down`, `core-restart`,
`resume-blocked`, `resumed-without-retune`) or `failed` (`source-removed`, `tuner-unavailable`,
`invalid`), and on a `cancelled` identify job the core ended because the receiver
feed was paused (`source-paused`; absent when the operator cancelled). Passive jobs have ids `passive-<sourceId>`. Identify jobs also
carry `identify` (see `POST /api/scanner/identify`). A probe's `transport` is
`offset`, `channel` or `replay`: a probe fed from an IQ capture rather than
the live stream ([IQ capture on detection](#iq-capture-on-detection)). Its
`trackId` is the full tracker id, `<sourceId>-<suffix>`; a `spectrum:frame` track
carries only the suffix (see [spectrum:frame](#spectrumframe)).

A job in `paused(preempted-job)` carries `preemptedBy: { jobId, name }`: the job
that holds its source lease now (`name` is null when that job has none). The field
is absent in every other state or reason, and when no other job holds the lease.
It is derived when the job is read and never stored. The paused job's
`scanner:job` event is sent again when the holder changes or the lease is freed.

Startup is bounded to 15 seconds; identify uses the smaller of that cap and
`timeoutMs`. A source disconnect during startup fails the job with
`tuner-unavailable` and releases its resources. Deadlines are evaluated on the
service tick. A terminal REST state does not prove teardown has finished:
new admission may still return 409 with `details.reason: "releasing"` while
restore, decoder and probe cleanup completes. Terminal job WS publication
follows teardown.

`unrestorable` lists the tuner fields the job's end did not write back: fields
whose previous value was unknown, and fields whose restore could not be written
(for example while the source is disconnected). Those restores are re-queued
and run on the source's first data after it reconnects, even if the job is
deleted in between.

Sweep jobs carry the `lockoutExclusions` of their current plan (see
`POST /api/scanner/plan`; runtime only, not persisted, recomputed when the job
is created, edited or restored). Setting, clearing or deleting a lockout
replans every live sweep job on the discovery's sources whose list changes and
sends `scanner:job`.

Jobs also carry the `decodedElsewhere` entries of their current plan (see
`POST /api/scanner/plan`), runtime only like `lockoutExclusions`. They are
recomputed at the same points and after decoder changes. Since 2026-10-16,
`bandPlanSkips` entries are carried the same way.

`progress.hitStats` is `{ discoveries, hits, newDiscoveries, truncated }`
since the job started: see `GET /api/scanner/jobs/:id/hits`.

`progress.coverage` of a sweep is the share of planned hops visited in the last
full sweep (the current one before that), not a share of time or of the spectrum
heard. In-window, it is settled samples over observed samples.

`progress.hops` (job views from `GET /api/scanner/jobs` and `GET /api/scanner/jobs/:id`;
absent without a sweep scheduler and from `scanner:progress`) has one entry per planned
hop, including its current visit. `timeMs` is wall time from tune to leave, and it adds up:

```text
measuredSettleMs + measuredStaleMs + measuredDwellMs + measuredQualifyMs + holdMs + overheadMs = timeMs
```

All in whole ms, none negative:

| Field               | What it counts                                                                                                                                                                |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `measuredSettleMs`  | From the tune's answer to the first block of its epoch, that block's own length left out. Includes the tune's latency when the epoch opened before the answer.                |
| `measuredStaleMs`   | Blocks of the previous hop's IQ the engine discarded after settling, each counted at most at its length (a block's excess is settle or overhead).                             |
| `measuredDwellMs`   | Heard blocks of the planned dwell: their sample time, at most the wall time they took.                                                                                        |
| `measuredQualifyMs` | The same, past the planned dwell: waiting for a gate's or a young track's class answer, or listening for a carrier's gap.                                                     |
| `holdMs`            | The visit's holds, from the first hold's start to the leave (unchanged).                                                                                                      |
| `overheadMs`        | The rest: tune command and action queue latency, and a dwell's stream arriving later than its samples. The next tune is sent at a visit's end, so no gap sits between visits. |

The `measured*` fields are what a visit took. `spec.settleMs`, `spec.dwellMs` and
`plan.hops[i].dwellMs` are what was planned. Paused time is in none of them: the running phase closes where the
pause began and restarts when it ends, as for `timeMs`. A visit started during a pause
counts from the pause's end. A resume restarts the visit, whose earlier phases and holds
stay counted. A replan carries a hop's totals to the one new hop nearest it (a hop
that no longer has one starts from zero), so a job's total over `hops` can fall after a
replan; each hop still adds up. All these fields are optional on the wire.

#### PATCH /api/scanner/jobs/:id

Live edit. The hop plan changes at the next hop; detection masks, protocol
matching, probes and `signalsOnly` change as soon as the PATCH returns. Allowed keys: `thresholdDb`,
`sensitivity`, `exclusions`, `hold`, `revisit`, `record`, `protocols`,
`capture`, `signalsOnly`, `skipDecodedElsewhere`, `skipBandPlanSkips` and `ranges`; other keys are ignored. The keys are merged into the spec the job
was created with (only `sourceId` and `mode` are pinned), so derived fields
follow the edit and keep their provenance: `{"sensitivity": "high"}` gives
100 ms integration unless the job set `integrationMs` itself. While the job
holds the lease, the engine takes the new tuning at once. The edit is
previewed first; a preview with errors is rejected (400
`SCANNER_PLAN_INVALID`). Returns `{ job, plan, issues }`. 409 `SCANNER_JOB_TERMINAL` for an ended job, 409
`SCANNER_IDENTIFY_NOT_EDITABLE` for an identify job.

```bash
curl -X PATCH http://localhost:9000/api/scanner/jobs/j_01JA2T6Q4M3XZ8R6V5W2NKD7QH \
  -H 'Content-Type: application/json' -d '{"sensitivity": "high"}'
```

`ranges` is the full state of the job's effective ranges: the job's
`spec.ranges` (operator ranges, then bandplan ranges), in the same order and with
the same count. Read them from the job, change what you need, and send the whole
array back (the example assumes the job reported exactly these two ranges). Only the live fields `enabled`, `protocols`, `name`, `dwellMs` and
`sensitivity` may differ. A live field missing from an element clears it, so an
element without `protocols` drops that range's protocols. The edges, `rasters`,
`obwHz` and `bandplanId` are locked for the job's lifetime. A changed locked
field, or a different number of ranges, is 400 `SCANNER_PLAN_INVALID` with one
`range-locked` issue per offending range (`details: { index, fields }`) or for the
count (`details: { reason: "range-count", expected, received }`). Disabling every
range is `range-empty`. The hop plan changes at the next hop; masks, protocol
matching and probes follow at once. The edit persists with the job, and later
patches of any key keep it.

Breaking change for clients that echo their create body: before SF1 a `ranges`
key in a PATCH was ignored; now it is validated as the full effective state. A
create body (operator ranges only, without inherited rasters or band-plan
ranges) usually fails with `range-locked`, and one that passes clears the
protocols its ranges inherited. Leave `ranges` out unless you mean to edit them.

Each stored edit remembers the edges (and band plan) of the range it was made
for. If the job's band plan changes later (a range added, removed or moved), an
edit applies only to the range at its position that still has those edges;
edits that no longer match are dropped, and the response reports one
`range-locked` issue with severity `warning` and
`details: { reason: "range-live-stale", dropped, expected, received }`. It never
blocks the PATCH, is reported in that PATCH's answer only (not stored in the
job's `issues`), and the dropped edits are discarded so later PATCHes do not
repeat it. A PATCH that sends `ranges` itself is different: if the band plan
changed since the client read the job and an edit it sent would not land, the
PATCH is refused with 400 `SCANNER_PLAN_INVALID` and a `range-locked` error with
`details: { reason: "range-plan-changed", dropped, expected, received }`; the job
is unchanged. Read the job again (a PATCH of another key re-plans it against the
current band plan) and resend.

```bash
curl -X PATCH http://localhost:9000/api/scanner/jobs/j_01JA2T6Q4M3XZ8R6V5W2NKD7QH \
  -H 'Content-Type: application/json' \
  -d '{"ranges": [{"startHz": 446000000, "endHz": 446200000, "rasters": [{"spacingHz": 12500, "firstChannelHz": 446006250}], "name": "PMR", "dwellMs": 400}, {"startHz": 448000000, "endHz": 448200000, "rasters": [{"spacingHz": 12500, "firstChannelHz": 448006250}], "enabled": false}]}'
```

```json
{
	"error": "ScannerApiError",
	"code": "SCANNER_PLAN_INVALID",
	"message": "The job spec has errors; ranges: the running job's ranges, edges and channel spacing unchanged",
	"fields": [
		{
			"field": "ranges",
			"expected": "the running job's ranges, edges and channel spacing unchanged"
		}
	],
	"details": {
		"issues": [
			{
				"code": "range-locked",
				"severity": "error",
				"message": "a running job's ranges cannot change; stop it to change edges or channel spacing",
				"details": { "index": 1, "fields": ["endHz"] }
			}
		]
	}
}
```

#### POST /api/scanner/jobs/:id/pause, /resume, /cancel

Each returns the `ScanJob`. `resume` takes an optional body
`{"takeover": true}`:

- from `paused(operator)` with the lease (no operator or relay write since
  the pause): resumes at the same hop;
- from `paused(operator)` after an operator or relay write took the lease:
  re-acquires it. 409 `SCANNER_TAKEOVER_REQUIRED` with `details.impact` when
  the impact grew beyond what was consented and `takeover` is not set (the
  job stays `paused(operator)`; taking the lease from a lower-priority job
  counts as a grown impact); 409 `SCANNER_SOURCE_BUSY` moves it to
  `paused(resume-blocked)` when a job of equal or higher priority holds the
  lease (a transient
  refusal, `details.reason` `releasing`, `recovery-pending` or
  `holder-starting`, leaves it `paused(operator)`);
- from `paused(resumed-without-retune)` (a plain resume of the receiver feed held
  the sweep): re-holds the source's decoders and retunes to the sweep's current hop;
  without the lease (an operator or relay write took it meanwhile) it re-acquires
  it as from `paused(operator)`, with the same 409s;
- from `paused(core-restart)`: re-acquires the lease, re-opens the engine and
  restarts the sweep from its first hop (boot resumes with `resume.onBoot` do
  the same once the source's data starts);
- from `paused(resume-blocked)` (automatic resume found more to disturb than was
  consented, or an earlier resume was refused): re-acquires the lease and carries on
  with its progress. While the impact is still grown, a plain resume answers 409
  `SCANNER_TAKEOVER_REQUIRED` with `details.impact`, and `message` names who a resend
  with `takeover: true` interrupts; once those consumers are gone a plain resume is
  enough. A job of equal or higher priority holding the lease answers 409
  `SCANNER_SOURCE_BUSY` with or without `takeover`: stop that job or wait for it, then
  resume. A takeover accepted here becomes the new consent for later automatic resumes;
- from `paused(preempted-*)`: arbitrates at once; `takeover` is not required
  (sending it records the current impact as consented for later
  auto-resumes); 409
  `SCANNER_SOURCE_BUSY` while another job holds the lease
  (`details.holderJobId`) or a better-placed job waits for it
  (`details.waiter`);
- from `paused(source-down)` after a dropout: 409 `SCANNER_SOURCE_DOWN` while the source
  sends no data (a TCP reconnect without data still counts). There is nothing to resume
  yet; the job continues by itself when data returns, or `cancel` ends it (on a feed
  paused by hand the answer is 409 `SOURCE_PAUSED`: resume the feed first). Once data
  is back a resume carries the job on, in case it is still waiting;
- from any other paused reason while the source sends no data: 409
  `SCANNER_SOURCE_DOWN`, with or without `takeover`. The job keeps its reason. No
  automatic resume runs while the source sends no data. When data returns a job with
  `resume.autoAfterIdleMs` in `paused(preempted-*)` resumes once its idle time has passed, a
  `paused(preempted-job)` whose holder ended meanwhile gets the lease, and a
  `paused(core-restart)` with a pending `resume.onBoot` restarts; any other waits for
  another resume. The `message` says which.

Every 409 `SCANNER_TAKEOVER_REQUIRED` (create or resume) carries
`retryWith: {"takeover": true}`, the body field that makes the same call go ahead; on
`resume` its `message` ends by naming the call
(`POST /api/scanner/jobs/<id>/resume with the body {"takeover": true}`). A
`SCANNER_SOURCE_BUSY` has no `retryWith`: takeover does not help there.

| Paused reason                                          | Source has no data                                                                                                                                                   | Source has data                                                        |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `source-down`                                          | `SCANNER_SOURCE_DOWN`; waits                                                                                                                                         | carries on (normally by itself already)                                |
| `operator`, `resumed-without-retune`, `resume-blocked` | `SCANNER_SOURCE_DOWN`; stays                                                                                                                                         | resumes, with the 409s above                                           |
| `preempted-*`                                          | `SCANNER_SOURCE_BUSY` while a job holds the lease or waits with a better claim, else `SCANNER_SOURCE_DOWN`; stays, and no idle timeout resumes it until data returns | arbitrates, with the 409s above; resumes by itself after its idle time |
| `core-restart`                                         | `SCANNER_SOURCE_DOWN`; stays, and a pending `resume.onBoot` waits for data                                                                                           | restarts from its first hop; by itself with `resume.onBoot`            |

A feed paused by hand answers 409 `SOURCE_PAUSED` before any of these. A source that has
sent no data since the core started counts as no data.

A refused resume changes nothing but the reason (`SCANNER_SOURCE_BUSY` moves
`paused(operator)` and `paused(resumed-without-retune)` to `paused(resume-blocked)`,
as above), and the job keeps its pass, hop statistics, discoveries and `startedAt`.
A resumed job hops again from where it was, except from `paused(core-restart)`, which
starts again from its first hop. A `paused(resume-blocked)` job stays blocked across a
core restart, even with `resume.onBoot`: it does not resume by itself, and its first
resume after the restart asks for consent again; its hops restart from the first. The
`reason` plus the answer's `code` and `message` always give the next step; `job.impact`
holds the impact last reported.

`pause` on `paused(preempted-*)` is **Stay here**: the job becomes
`paused(operator)` without taking the lease back and no longer auto-resumes.

A `ScanJob` carries `resumeAt` (ISO time of the automatic resume, `null` when none is
scheduled, while held, or while the source sends no data) and `resumeHeldBy` (`audio`, `identify`, `recording` or
`null`). An elapsed deadline reads as the time it was first seen elapsed and stays fixed while resume is pending.
These activity holds apply to automatic resume after operator or relay preemption;
job-to-job lease hand-back is unaffected. The idle clock is held while an identify
trial runs on the job's source and
while someone listens to live audio on that source through a gating squelch (manual
threshold below 0, or auto), plus 3 s after the squelch closes; it then restarts
from the full `resume.autoAfterIdleMs`. Recording activity does not hold it yet.

409 `SCANNER_INVALID_TRANSITION` when the action does not apply to the
current state (`resume` of a job that is not paused, whose `message` names the state
and the next step, such as "already running; nothing is needed"; every paused reason
answers as above), 409 `SCANNER_IDENTIFY_NOT_PAUSABLE` for pause/resume on an
identify job.

`cancel` of a job that already ended (`completed`, `cancelled` or `failed`,
identify jobs included) answers **200** with the unchanged job: no state
change, no end action, no event and no persistence write, so a client may cancel
without first checking the state. (Before the 2026-10-18 core it answered 409
`SCANNER_INVALID_TRANSITION`.) A cancel racing a natural completion ends in
exactly one terminal state. An unknown id stays 404; `pause` and `resume` of an
ended job keep the 409 `SCANNER_INVALID_TRANSITION`.

```bash
curl -X POST http://localhost:9000/api/scanner/jobs/j_01JA2T6Q4M3XZ8R6V5W2NKD7QH/resume \
  -H 'Content-Type: application/json' -d '{"takeover": true}'
```

#### GET /api/scanner/jobs/:id/hits

Per-job hit statistics: a hit is one observation of the job attributed
to a discovery, counted once per observation and job (a job that joins an open
track is credited once too). `?limit=n` (1–500, default 100). 404
`SCANNER_JOB_NOT_FOUND` for an unknown job.

```json
{
	"jobId": "j_01JA2T6Q4M3XZ8R6V5W2NKD7QH",
	"stats": {
		"discoveries": 12,
		"hits": 57,
		"newDiscoveries": 3,
		"truncated": false
	},
	"hits": [
		{
			"jobId": "j_01JA2T6Q4M3XZ8R6V5W2NKD7QH",
			"discoveryId": "d_01JA2T7B9S0KQ4M3XZ8R6V5W2N",
			"hits": 9,
			"firstHitAt": "2026-10-13T14:00:02.000Z",
			"lastHitAt": "2026-10-13T14:02:11.000Z",
			"firstSeenInJob": true,
			"lastDurationMs": 2350
		}
	]
}
```

`hits` is most recent hit first. `firstSeenInJob` means an observation of this
job created the discovery. `lastDurationMs` is the length in ms of the
most recent ended observation credited to the discovery in this job: null
until one has ended, and while a newer observation is open it keeps the
previous value; the same
entries ride on `jobHits` in `scanner:discovery` events. In memory only: the counts reset when the job
starts (not on resume), are dropped when the job is deleted and are empty after
a restart. At most 2,000 discoveries are tracked per job; further hits count
in `stats.hits` only. The counts are best-effort: the job remembers the last
4,096 observations it credited, and once that memory has dropped one a
re-placed observation may count twice. Either case sets `truncated: true`.

#### DELETE /api/scanner/jobs/:id

Removes an ended job (`completed`, `cancelled`, `failed`); its discoveries
stay. **204**; 409 `SCANNER_JOB_NOT_TERMINAL` while the job runs or is paused.

#### GET /api/scanner/discoveries

Query parameters: `jobId`, `sourceId`, `protocol`, `minConfidence`
(`activity` | `candidate` | `classified` | `decoded`), `freqMinHz`,
`freqMaxHz`, `since` (ISO 8601), `encrypted` (boolean), `q` (≤ 100 chars),
`identity` (`<kind>:<value>`, ≤ 100 chars), `sort` (`lastSeen` | `frequency` |
`confidence`), `cursor`, `limit` (1–500), `view` (`full`, the default, or `compact`).

`q` is a case-insensitive substring search over the operator label and the
decoded identity value. Everything it matched before (the label alone) still
matches. Metadata lists such as talkgroups or capcodes are not searched.

`identity` keeps discoveries whose identity has exactly that kind and value.
The value is compared case-insensitively after trimming. The kind is one of
`dmr-cc`, `p25-nac`, `nxdn-ran`, `ysf-dgid`, `dstar-call`, `dpmr-cc`,
`pocsag-capcode`, `aprs-call` and `ism-model`. An unknown kind, a missing colon
or an empty value is 400 `VALIDATION_ERROR`. All filters combine with AND; sort,
cursor and limit work as for the other filters.

```bash
curl 'http://localhost:9000/api/scanner/discoveries?protocol=dmr&minConfidence=decoded&limit=50'
curl 'http://localhost:9000/api/scanner/discoveries?identity=dmr-cc:1'
```

```json
{
	"items": [
		{
			"id": "d_01JA2T7B9S0KQ4M3XZ8R6V5W2N",
			"frequencyHz": 446056250,
			"frequencyKey": "r:446056250",
			"measuredOffsetHz": -280,
			"bandwidthHz": 9800,
			"protocol": "dmr",
			"family": "digital-voice",
			"class": "tdma-ms",
			"confidence": "decoded",
			"identity": { "kind": "dmr-cc", "value": "1" },
			"encrypted": false,
			"coChannel": [],
			"firstSeenAt": "2026-10-10T13:56:02.000Z",
			"lastSeenAt": "2026-10-10T14:02:15.000Z",
			"observationCount": 7,
			"airtimeMs": 41200,
			"signal": {
				"best": {
					"peakDbfs": -38.5,
					"meanDbfs": -41.0,
					"snrDb": 51.5,
					"floorDbfs": -92.5
				},
				"last": {
					"peakDbfs": -40.0,
					"meanDbfs": -42.5,
					"snrDb": 50.0,
					"floorDbfs": -92.5
				}
			},
			"metadata": {
				"talkgroups": ["9"],
				"sources": ["2060945"],
				"slots": [1],
				"callsigns": [],
				"capcodes": [],
				"ismModels": []
			},
			"sourceIds": ["rtl"],
			"jobIds": ["j_01JA2T6Q4M3XZ8R6V5W2NKD7QH"],
			"tuningTrust": "commanded",
			"evidence": { "recordings": 3, "psd": true, "iq": false }
		}
	],
	"nextCursor": "eyJ0IjoxNzI4NTY4OTM1MDAwfQ"
}
```

Pass `nextCursor` as `cursor` for the next page; `null` ends the list.

Current cores add `storeEpoch` and `storeRevision` to the page and `revision` to each
item; see [Discovery revisions](#discovery-revisions).

#### Discovery last activity

`lastActivity` (optional, additive) names the latest Activity event attributed to a
discovery: `eventId` (read it with [`GET /api/activity/:eventId`](#get-apiactivityeventid),
which answers 404 once the event expired) and `producedAt` (ISO time). It is absent when no
event is attributed and on cores that do not attribute Activity events to discoveries. The
field is optional and not yet populated by the current core: clients must not expect it, and
fall back to Activity filtered by the discovery's frequency. Talkgroups and sources in
`metadata` can come from the scanner's own decode check, so they need not match any Activity event.

#### Discovery revisions

Answers and events can arrive out of order (an HTTP answer held while the core works, a
WebSocket event sent first). A current core orders them with one store-wide revision
counter, so a client can keep the newest state of each discovery. All fields are optional
and additive; older cores omit them.

- `revision` on every discovery (lists, detail, PATCH answers, events): the revision of
  the record's last change. Every change to a record (an observation, an operator edit, a
  merge into it) takes a new revision from one counter, so a record's revision strictly
  increases. A record unchanged since the core started reads `1`.
- `storeEpoch`: an opaque string, new each time the core starts. Revisions restart with
  it and are never compared across epochs: on a new epoch, drop what you cached and read
  again.
- `storeRevision`: the store-wide revision when the answer was taken. On detail answers no
  record in it has a newer one; on PATCH answers it is the revision of that edit, taken when
  it was applied. On list pages it is taken when the read starts: the read yields to other
  work, so a returned row can carry a newer `revision` than the page's `storeRevision`.
- On `scanner:discovery` events: `revision` (the record's new revision, or for `deleted`
  the revision of the removal; for `merged`, every id in `mergedIds` was removed at that
  same revision) and `storeEpoch`.
- `DELETE` answers 204 with the headers `x-wavekit-store-epoch` and
  `x-wavekit-store-revision` (the store revision as the answer leaves, at or after the
  removal). CORS exposes both to browsers on another origin.

To apply an answer or event, order it on the record's `revision`, then the revision it
was read at (the answer's `storeRevision`; an event's own `revision`), then your own
order of requests: when the request started for a read, when it arrived for an event or a
mutation's answer. Keep per id the highest seen and apply a record, all its fields, when
it is at least that high. Two reads equal on both revisions are the same record, but
`coverage` and `hint` are worked out when it is read and can change without a new
revision: the later-started read is the fresher view. An event carries no `coverage`:
keep the one you hold. A deletion (DELETE, `deleted`, an id in `mergedIds`) is final,
since ids are never reused; take its revision from the DELETE headers, and when they are
missing (a 404, an older core) treat the deletion as final without a revision.

A page is complete only when it is the first page (asked without `cursor`) and its
`nextCursor` is `null`; the last page of a longer list has `nextCursor: null` too but
says nothing about the earlier pages. A complete page read at `storeRevision` R speaks
for every record its query matches: a record it did not list, from an answer read before
R, is stale. The counter never runs out in practice: at a million changes a second it
reaches `Number.MAX_SAFE_INTEGER` after about 285 years.

##### Compact rows

`view=compact` answers the same page, in the same order, with the same filters, `cursor`,
`nextCursor`, `storeEpoch` and `storeRevision`, but with small rows (`DiscoveryCompact`), 200 to
300 bytes each instead of 760 or more. Use it when listing many records; read
`GET /api/scanner/discoveries/:id` for the detail of one.

| Field           | Content                                                                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`            | The discovery id                                                                                                                           |
| `frequencyHz`   | Its frequency                                                                                                                              |
| `class`         | The classifier's reading of the signal; `unknown` until it has one. Never null                                                             |
| `protocol`      | The published protocol. A weak record shows `unknown` unless it publishes a digital voice hint. Never null                                 |
| `confidence`    | `activity`, `candidate`, `classified` or `decoded`. A weak digital voice hint has `activity` confidence. Never null                        |
| `evidenceLevel` | `weak` without a valid proof or with a dsd-fme `digital-undecoded` proof (sync only or checked TG/SRC with unknown CC). Otherwise `proven` |
| `identity`      | `{ kind, value }`. Null when none is published: nothing decoded one, or a digital-voice decode whose content is not yet checked            |
| `lastSeenAt`    | ISO time of the last sighting                                                                                                              |
| `recorder`      | `{ last: { code, at } }`, the analog recorder's last decision about it. Null when it remembers none (it keeps the latest 256 observations) |

A discovery has no `state` field: it is a record of what was heard, not a process, so a client
reading `state` gets nothing. Use `confidence` and `evidenceLevel` for how far it is established,
and `lastSeenAt` for whether it is recent. The `state` of a scanner job is on the job.

A read gives other API calls a turn every 2 ms of work: between rows while it filters and builds
them, and at most 1,064 comparisons apart (about 0.1 ms) while it picks the page. For N records and
a page of L at offset O it makes N filter visits, then at most N × (1 + 2 × log2 (O + L))
comparisons, or N × log2 N when O + L reaches half of N, then builds L rows. The whole read therefore
takes longer on a deep page of a large store (about 2 s of work for a page in the middle of a
million records), without holding other requests up for that long. The order uses each record's
sort keys as the read first saw them. A record merged or evicted during the read is left out, so a
page can come back short of `limit` with `nextCursor` still set. `storeRevision` is read before the
rows, so a row can carry a newer `revision`.

#### GET /api/scanner/discoveries/:id

The `Discovery` (metadata, co-channel links, operator fields). 404
`SCANNER_NOT_FOUND`.

When the requested id was absorbed by a merge, the response is the surviving
discovery with two extra fields: `absorbedInto` (the survivor's id, equal to its
`id`) and `requestedId` (the id you asked for). Update any stored link to the
survivor's id. The observations and evidence routes below resolve an absorbed id
the same way and serve the survivor's data.

Resolution works only while the core still knows the mapping and the survivor still
exists. The mapping comes from a recording alias, or from an in-memory index of the
latest 16 384 merges (oldest evicted first, lost on restart). Otherwise the absorbed
id answers 404 like any unknown id.

The detail answer may also carry `trialMemory`: the replay trials the scanner remembers
for this discovery (at most 16, kept across restarts), which it uses to try the trial
that worked first next time. Absent when nothing is remembered; never on list pages or
events. Each entry is a `DiscoveryTrialMemory`:

- `protocol` and `decoder` (the decoder type that ran it, `analog-demod` for an analog
  trial);
- `attempts` and `decoded`: how often it ran to the end and how often it identified the
  signal;
- `consecutiveFailures`: failed attempts since the last success;
- `lastOutcome`: `decoded`, `heard`, `no-sync`, `crc-errors`, `timeout`, `data-like` or
  `carrier-only`;
- `lastAt` and, when it ever succeeded, `lastDecodedAt` (ISO 8601).

The detail answer may also carry `recorder` (`ScannerRecorderDiscovery`): the analog voice
recorder's decisions about this discovery's observations. `last` is the newest decision
(`code`, `at` ISO 8601, `sourceId`, `observationId`, `discoveryId`, and on newer cores
`unclean` as in `recorder.recent`) and `counts` the decisions per code. Codes are listed in `SCANNER_RECORDER_DECISIONS` and explained in
[recorder decisions](engineering/scanner-rules.md#recorder-decisions).
Absent when the recorder decided nothing about it (it remembers its last 256
observations, and forgets at a restart); never on list pages or events.

```json
"recorder": {
	"last": {
		"code": "finalized",
		"at": "2026-01-15T12:00:35.200Z",
		"sourceId": "rtl",
		"observationId": "01m6g3…",
		"discoveryId": "d_01m6g3…"
	},
	"counts": { "started": 1, "voiced": 1, "finalized": 1 }
}
```

#### GET /api/scanner/discoveries/:id/observations

`{ items: Observation[], nextCursor }`; `cursor` and `limit` (1–500, default
100). Each observation has the sample range, centre, OBW, levels, duty,
hypotheses, the decode evidence and flags. 404 `SCANNER_DISCOVERY_NOT_FOUND`.

#### Discovery coverage

Discovery records from `GET /api/scanner/discoveries` and
`GET /api/scanner/discoveries/:id` may carry optional `coverage`: the decoders
whose placements cover the discovery's `frequencyHz` on one of its `sourceIds`,
computed when the record is read (never stored). Each entry is a
`DiscoveryCoverage`:

```ts
interface DiscoveryCoverage {
	decoderId: string // 1-64 characters
	state: "running" | "suspended" | "stopped"
	suspensionReason?: DecoderSuspensionReasonCode // when suspended
}
```

At most 3 entries, running decoders first. An absent `coverage` means unknown
(the core makes no claim, for example when decoder status is unavailable); an
empty array means verified that no decoder placement covers the frequency.
A channel placement covers its `channelHz` plus or minus half its channel width. Each
channel entry in a decoder status's `placements` reports that width as `channelWidthHz`
(the two-sided width the decoder is placed with, optional and additive); a placement
without one is assumed to cover 12.5 kHz.

#### PATCH /api/scanner/discoveries/:id

Operator fields: `label` (≤ 100 chars), `notes` (≤ 2000), `lockout`
(boolean; stops its probes, blocks listen and, from the 2026-10-13 core, skips the frequency
in sweeps on the discovery's sources: see `POST /api/scanner/plan`; a locked
discovery is never evicted or pruned by age), `keep`
(boolean; never pruned by age). At least one key. Returns the `Discovery`.

A **200** confirms the journal write. Reads and events can show the change
earlier. If any line is refused, fails or remains unconfirmed after five
seconds, the response is **503** `SCANNER_DISCOVERY_WRITE_UNCERTAIN`. The edit
stays in memory. A late write or snapshot can still save it. After a restart,
read the discovery again to see what was recovered.

```bash
curl -X PATCH http://localhost:9000/api/scanner/discoveries/d_01JA2T7B9S0KQ4M3XZ8R6V5W2N \
  -H 'Content-Type: application/json' -d '{"label": "Site A repeater", "keep": true}'
```

#### DELETE /api/scanner/discoveries/:id

Deletes the discovery with its evidence and recordings (`scanner:discovery`
`change: "deleted"`). **204**; 404 `SCANNER_NOT_FOUND`; 409
`SCANNER_DISCOVERY_HOLDS_KEPT_RECORDINGS` when one of its recordings is kept
(see [Recordings](#recordings)): nothing changes; unkeep first. The check runs
before any change and again before each recording file is unlinked: if a Keep
commits while the delete runs, the discovery is already gone but the kept file and
its folder stay (files removed before it stay removed) and the request answers 409. Inactive pruning and capacity eviction skip a discovery that holds a kept
recording.

Success waits for accepted evidence writes and recording moves to drain and
for the discovery's evidence/recording folders to be removed. Live and recent
producer references are invalidated; later completions cannot recreate
downloadable evidence for the deleted ID. Downloads require an existing
discovery even if orphan files remain. Filesystem deletion failures reject the
request. This does not promise transactional power-loss durability or change
the separate capture-retention policy.

#### GET /api/scanner/recordings/:recordingId

Downloads a recording as `audio/wav` (ids come from observations'
`recordingIds`). 404 `SCANNER_NOT_FOUND`.

```bash
curl -o call.wav http://localhost:9000/api/scanner/recordings/<recordingId>
```

#### GET /api/scanner/discoveries/:id/evidence/psd and /evidence/iq

`psd`: the best power spectrum snapshot (`application/json`). `iq`: the latest
IQ snippet (`application/octet-stream`, cu8, ≤ 1 s at 48 kHz). 404
`SCANNER_NOT_FOUND` when none is stored.

#### POST /api/scanner/discoveries/:id/listen

Before the channelizer, points live audio at the discovery when it is in the
current window: sets `offsetHz` (restarting the live pipeline) and starts live
audio if it was idle.

```json
{
	"mode": "live-audio",
	"sourceId": "rtl",
	"frequencyHz": 446056250,
	"offsetHz": 55970,
	"httpUrl": "http://localhost:8081/stream",
	"wavUrl": "http://localhost:8081/stream.wav"
}
```

`httpUrl` and `wavUrl` are the live-audio stream URLs, with the same host rule as
[`GET /api/live-audio/status`](#get-apilive-audiostatus): in legacy mode the
`localhost` fallback follows the request's `Host` per response.

409 `OUT_OF_WINDOW` with `details` saying why:

- live audio runs on another source: `{ liveSourceId, sourceId }`;
- the source centre is unknown: `{ sourceId }`;
- the discovery is outside the current window: `{ offsetHz, usableHalfSpanHz }`;
- live audio refused the offset (`CHANNEL_OFFSET_OUT_OF_RANGE`; the previous
  offset is put back): `{ offsetHz }`.

Also 409 `LIVE_AUDIO_UNAVAILABLE` (live audio not configured), 409
`SCANNER_DISCOVERY_LOCKED_OUT`, 404 `SCANNER_DISCOVERY_NOT_FOUND`.

#### GET /api/scanner/recorder/decisions

Why nothing is recorded, in one read: the wideband analog recorder's recent decisions, newest
first, from the two rings `GET /api/scanner` shows as `recorder.recent` (64 decisions about
recordings) and `recorder.recentRefusals` (32 snapshot refusals). Present when the scanner is
configured; it reads memory only.

```bash
curl "http://localhost:9000/api/scanner/recorder/decisions?limit=20"
```

`limit` (optional) is 1 to 96, the two rings together (64 + 32); 20 by default. Any other value,
or another parameter, answers 400 `VALIDATION_ERROR` naming the field.

```json
{
	"at": "2026-01-01T10:07:00.000Z",
	"limit": 20,
	"items": [
		{
			"at": "2026-01-01T10:06:50.000Z",
			"code": "refused:tuning",
			"outcome": "refused",
			"kind": "snapshot",
			"sourceId": "rtl",
			"observationId": "o-9f2",
			"discoveryId": "d-41c",
			"frequencyHz": 100000000
		}
	],
	"held": 96,
	"counts": { "refused:tuning": 31, "finalized": 12 },
	"refusalAttempts": { "refused:tuning": 240 },
	"streak": {
		"since": "2026-01-01T10:00:00.000Z",
		"durationMs": 420000,
		"newestCode": "refused:tuning",
		"newestAt": "2026-01-01T10:06:50.000Z",
		"refusals": 31,
		"raisesStatus": true,
		"pending": false,
		"fix": "GET /api/sources (sources[].tuningUnproven), then POST /api/tuner/:sourceId/take-back"
	}
}
```

Each item: `code` (one of the [recorder decisions](engineering/scanner-rules.md#recorder-decisions)),
`outcome` (`kept` for `finalized`, `refused`, `discarded`, or `progress` for
`started`, `shadow`, `classed`, `voiced` and `evicted`), `kind` (`session`: about a recording;
`snapshot`: a refusal before any recording started), the source, observation and discovery ids
(`discoveryId` null for a shadow not yet placed), `frequencyHz` (the discovery's frequency now;
null without a discovery or once it is gone) and, when the decision has them, `unclean` and
`receipt` as on `GET /api/scanner`. `held` is how many decisions the rings hold now; `counts`
counts every decision since the core started (a snapshot refusal once per observation and code)
and `refusalAttempts` every refused snapshot, as on `GET /api/scanner`.

`streak` is null unless refusals with a fixable code (listed under
[`GET /api/status`](#get-apistatus) `recorder-refusal-streak`) follow the last kept file or
started recording: `since` (the first of them still known, a lower bound once the rings rolled
over; the core remembers it across reads until a file is kept, a recording starts and does not
fail with a fixable code, or no fixable refusal comes for over 5 minutes, and a gap that long
between two of them starts a new streak), `durationMs`, the `newestCode` and `newestAt`,
`refusals` (how many the rings hold, 0 once other codes pushed them out), `raisesStatus` (over
5 minutes and the newest at most 5 minutes old, unless a recording that started within
5 minutes of `since`, and at most 5 minutes ago, has no outcome yet), `pending` (a recording that
started has no outcome yet; an evicted recording has one) and `fix`. A recording's start and its outcome are
paired by `observationId` in the session ring, which holds the last 64 session decisions. The joined voice of each decision is not reported yet.

#### GET /api/identify

What the core already knows is at one frequency, with a proof level, in one read. It reads the
discoveries the scanner holds (the discovery list's `nearHz` window, nearest first): it never
retunes, starts no probe and listens to nothing. For a live test at the frequency, call
[`POST /api/scanner/identify`](#post-apiscanneridentify) (`confirm` names it). Present when the
scanner is configured.

```bash
curl "http://localhost:9000/api/identify?frequencyHz=100000000&toleranceHz=6250"
```

`frequencyHz` (required, above 0 and at most 100 GHz) and `toleranceHz` (optional, 0 to
1,000,000, default 6,250: half a 12.5 kHz channel, the discovery list's own bounds). Anything
else answers 400 `VALIDATION_ERROR`.

```json
{
	"at": "2026-01-01T10:07:00.000Z",
	"frequencyHz": 100000000,
	"toleranceHz": 6250,
	"level": "decoded",
	"best": {
		"discoveryId": "d-41c",
		"frequencyHz": 100003000,
		"offsetHz": 3000,
		"level": "decoded",
		"protocol": "pocsag",
		"class": "fsk2-wide",
		"confidence": "decoded",
		"evidenceLevel": "proven",
		"proofKind": "decoded",
		"identity": { "kind": "pocsag-capcode", "value": "1234" },
		"lastSeenAt": "2026-01-01T09:58:12.000Z",
		"possibleSpur": false
	},
	"others": [],
	"truncated": false,
	"confirm": { "method": "POST", "path": "/api/scanner/identify" }
}
```

`level` is the best of the rows: `decoded` (published confidence `decoded`, or a `decoded`
proof), `classified` (confidence `classified`, or an `analog-tone`, `analog-voice` or
`digital-undecoded` proof), `energy-only` (an `activity` or `candidate` record, a carrier-only or
unknown proof, or any `possibleSpur` record, which never reads higher) or `nothing` (no discovery within the
tolerance: nothing was recorded there, not proof that nothing transmits). Receiver spurs the
scanner flagged are left out, as on the discovery list. `best` is the row with the best level,
then the nearest, then the most recently heard; `others` has up to 8 more in that order.
Discoveries are read 50 at a time, nearest first; when the window holds more, the ones whose
published confidence is `decoded` are read too, so such a decode is not cut, and `truncated` is
true (a row decoded only by its proof under a lower confidence can still be left out then). `lastSeenAt` says how old each answer
is: an old decode is history, not what is on the air now.

#### POST /api/scanner/identify

Identify a signal in the current window: every plausible decoder tries it,
without retuning and without moving live audio. For the short version an agent
needs, see [Is that DMR at this frequency?](AGENTS-API.md#is-that-dmr-at-this-frequency). Body: `sourceId?`, `target` (exactly one of
`{frequencyHz, bandwidthHz?}` or `{all: true}`), `timeoutMs` (1000–120000,
default 15000; bounds only the wait for a signal), `protocols?`,
`exhaustive?` (default false: stop at the first accepted decode), `record?`
(default true). `bandwidthHz` (≤ 1 MHz) sets the match tolerance
`max(1 kHz, bw/2)`; send the waterfall's click width.

The signal-wait budget starts after usable IQ is admitted for the current
stream. Initial IQ admission has a separate `min(timeoutMs, 15000)` ms budget
from job creation. With no usable IQ, the job fails with `tuner-unavailable`;
a single target reports `unidentified`, empty trials and null nullable RF
statistics, while `all` reports no measured targets. A transmission found
within the signal-wait budget may finish its bounded decoder trials afterward;
`timeoutMs` is not an overall job-duration limit, except with `waitUntilSignal`.
`waitUntilSignal: true` stays waiting for a gated transmission for up to `waitMs`
(1000 to 600000, default 300000; only with `waitUntilSignal`); `timeoutMs` then
counts from that transmission and also ends its trials. No transmission in time:
`result.ended: "no-signal"`.

A decode awaiting its pair keeps its run for 3080 ms (`IDENTIFY_PAIR_WAIT_MS`,
once per run): acceptance needs a second decode at least 2000 ms later, and the
1800 ms DMR hold alone cannot reach it. A run with no decode keeps its plain hold.
With a first decode at the end of the hold, a DMR run lasts at most
1800 + 400 + 3080 = 5280 ms at the default 400 ms start latency.

A point request that a running job already answers returns that job with **200**
instead of **201**, and starts no second probe. It joins when it asks the same question:
the same source, the same `frequencyHz` and the same `max(1 kHz, bw/2)`. An offset or
narrower request gets its own job, since a job resolves the nearest track within its own
tolerance and that may be another signal. Its `protocols` must be contained in the running
job's; it must ask no more than that job does (`exhaustive`, `record`, a longer `timeoutMs`,
a wait the job does not have), and a plain request does not join a `waitUntilSignal` job,
which can take up to 10 min and end `no-signal`; and the job's remaining wait covers at least 90 % of what the request asks (`IDENTIFY_JOIN_COVERED_FRACTION`).
At the default 15 s, a repeat joins for the first 1.5 s, so a client retry starts nothing
and still gets at least 13.5 s of listening; a job that has its signal and is running
trials joins at any time, unless a gated timeout will cut them first. A later request is a new job with
its own full wait. If another job holds the probe slot, or the shared CPU budget (engines, probes, recordings
and analog trials) has no room, its runs queue for up to 3 s, then end `skipped-budget`
(`could-not-test`, `why: "budget"`); the trial's `reason` and the core log name which (`slot-busy`, `cpu-budget`,
`slot-still-freeing`), and a `cpu-budget` trial carries `budget`:
`{budgetCores, enginesCores, probesCores, recordingsCores}`. Identify runs above the CPU guard. A run for which a probe on its transport
is still stopping waits up to 8 s from its request instead, since a decoder can take 5 s to stop. A running job with no
`protocols` contains a named one only once its plan holds a runnable trial for it. A
finished job or a finished target never joins, and `target.all` never does. An epoch change preserves an
established single-target deadline; collected `all` targets may receive a
bounded re-resolution wait. Disconnect during active identify ends it with
the results collected so far.

```bash
curl -X POST http://localhost:9000/api/scanner/identify \
  -H 'Content-Type: application/json' \
  -d '{"target": {"frequencyHz": 446056250, "bandwidthHz": 12500}}'

curl -X POST http://localhost:9000/api/scanner/identify \
  -H 'Content-Type: application/json' -d '{"target": {"all": true}, "timeoutMs": 30000}'
```

**201**: a `ScanJob` with `spec.kind: "identify"` and `identify`:

```json
{
	"id": "j_01JA2TB0Q7ZPM1V8C4X2N6R3TY",
	"name": "Identify 446.05625 MHz",
	"state": "running",
	"spec": {
		"kind": "identify",
		"mode": "in-window",
		"sourceId": "rtl",
		"priority": 100
	},
	"identify": {
		"target": { "frequencyHz": 446056250, "bandwidthHz": 12500 },
		"timeoutMs": 15000,
		"protocols": [],
		"exhaustive": false,
		"record": true,
		"targets": [
			{
				"jobId": "j_01JA2TB0Q7ZPM1V8C4X2N6R3TY",
				"targetHz": 446056250,
				"state": "trying",
				"trials": [
					{
						"protocol": "dmr",
						"decoder": "dsd-fme",
						"mode": "auto",
						"transport": "offset",
						"outcome": "running"
					},
					{
						"protocol": "pocsag",
						"decoder": "multimon-ng",
						"mode": "multimon-ng",
						"transport": "offset",
						"outcome": "pending"
					},
					{
						"protocol": "ism",
						"decoder": "rtl433",
						"mode": null,
						"transport": null,
						"outcome": "unsupported",
						"reason": "needs-channelizer"
					}
				]
			}
		]
	}
}
```

400 (schema validation) when both or neither of `frequencyHz` / `all` are
given, or a bound is broken:

```json
{
	"error": "ValidationError",
	"code": "VALIDATION_ERROR",
	"message": "Invalid request body: target: object with fields frequencyHz, bandwidthHz, all; exactly one of frequencyHz or all",
	"fields": [
		{
			"field": "target",
			"expected": "object with fields frequencyHz, bandwidthHz, all; exactly one of frequencyHz or all"
		}
	]
}
```

409 `OUT_OF_WINDOW` with `details.window` and `details.next`, the call that fixes it.
The room is the usable half span minus half the target's `bandwidthHz`. The suggested
centre is half the room below the target, at most 100 kHz (above it when below would pass the
tuner's lower limit of 24 MHz); when that would land inside
the 12.5 kHz DC exclusion it is the middle of what is left past it. So the target stays inside
the window and off the DC spike. With under 12 501 Hz of room, or a target outside the tuner's
24 to 1900 MHz, no centre fits, and `next`
holds only `effect`, saying so, with no call to make:

```json
{
	"error": "ScannerApiError",
	"code": "OUT_OF_WINDOW",
	"message": "The target is outside the tuned window; tune first",
	"details": {
		"window": { "startHz": 445180800, "endHz": 446819200 },
		"next": {
			"method": "POST",
			"path": "/api/tuner/rtl/tune",
			"body": { "frequencyHz": 446900000 },
			"effect": "Moves the receiver, and anything listening in the old window with it. Then repeat this identify request; the centre suggested keeps the target off the DC spike.",
			"then": { "method": "POST", "path": "/api/scanner/identify" }
		}
	}
}
```

409 `SCANNER_SOURCE_BUSY` while a sweep holds the source's tuner
(`details.reason: "held"`, `details.holderJobId`, and `details.next` as above with
`preempt: true` in its `body` and what that does to the job in its `effect`; for
`target.all` its frequency is the current centre); 503 `SCANNER_DISABLED`. A
`SCANNER_SOURCE_BUSY` for a relay client (`details.reason: "relay"`) has no `next`:
no call takes the tuner from it.

409 `SCANNER_IDENTIFY_BUSY` when a new request finds 8 identify jobs alive on the source
(`IDENTIFY_MAX_ALIVE_JOBS`); a request that joins one does not count. `details.next` holds
`effect` and `jobs` (`id`, `path`), the jobs to wait for or cancel. It is 409 and not 429
because this is a state of the source that ends when a job does, not a request rate, and a
client retrying on 429 would only add requests. The probe slot takes one run at a time and a
run queues for at most 3 s, so 8 runs of at most 5.28 s (42 s) are already far past what the
slot can answer, and each new job preempts scan and passive probes again. Jobs waiting on a
gate hold no slot, so 8 still leaves room for several of them.

Each final target carries `verdict`, the answer in one closed code. The lists are
`scanner.identifyVerdictCodes` and `scanner.identifyVerdictWhy` in `GET /api/enums`:

| `verdict.code`              | Meaning                                                                                             |
| --------------------------- | --------------------------------------------------------------------------------------------------- |
| `decoded`                   | A confirmed identity that met acceptance. `protocol` is what it is, which may not be what you named |
| `heard-digital-unconfirmed` | A lone sync, one decode, or an identity capped by a leak flag. Never `decoded`                      |
| `undecodable`               | A signal is there and every plausible trial ran and found nothing                                   |
| `nothing`                   | No signal, with the proof below                                                                     |
| `could-not-test`            | See `verdict.why`                                                                                   |

`verdict.why`, only on `could-not-test`: `budget`, `unsupported-protocol`,
`unsupported-format`, `decoders-unavailable`, `no-live-audio`, `window-moved`,
`source-lost`, `cancelled`, `interrupted` (a trial was cut short), `artefact`, `unknown`,
`no-samples`, `signal-nearby`.

`nothing` needs proof of all three, fixed when the target ends. IQ blocks of the current epoch
kept arriving: their end sample advanced since the job began, the newest block is no older than
10 block times (500 ms at the default 50 ms), and a gap (two blocks more than 10 block times
apart) was followed by at least 40 block times (2 000 ms) of blocks with no further gap by the
deadline, so a stall early in a long wait is forgiven and one in its last 2 s is not.
`measurements.snrDb` is not null, and the level over the inner part of the tolerance (the
strongest spectrum bin centred within the tolerance less one bin, at least half a bin) is below
the block's `thresholdDb`; `measurements.snrDb` itself reads the whole tolerance and may be
higher. No live track, other than a spur or an IQ image, is within 12 500 Hz of the target.
Without the first two it is `no-samples`: a source can stay connected at rate 0 with no
source-down, as with a dongle pulled behind `rtl_tcp`. A level at or above the threshold or a
track close by is `signal-nearby`. `result.nearbyHz` is then the centre of the nearest live
track within 12 500 Hz, else of the live track whose span (half its `obwHz` plus one bin) holds
the level's bin, else that bin's centre, which is not necessarily a signal's centre: ask again
with `bandwidthHz`, or at the track's frequency.

One plausible trial that did not run withholds `undecodable`. Analog voice with no tone
is `undecodable`, with `result.analog` beside it and `verdict.analogHeard: true`, also set beside
`heard-digital-unconfirmed`, where a lone sync over voice is usually the voice; a standard tone on a trusted frequency is
`decoded` with the analog protocol. `verdict.protocol` is what was decoded or heard,
otherwise the one protocol the request named. `verdict.confirmedAcrossJobs: true`, only on
`decoded` from a live dsd-fme probe run, says this job heard one burst and the match came first:
a matching decode, or the last clean occurrence of an identity already accepted on this signal,
2 s to 5 min earlier (`CONFIRM_WINDOW_MS`). An older one does not count, though the discovery store
keeps its acceptance: a DMR colour code has 16 values, so one false line matches an accepted value
by luck 1 time in 16, and with no limit on age a channel that carried DMR last month would read
`decoded` for that line for good. The job then needs its own pair (the run is kept 3080 ms for it),
or answers `heard-digital-unconfirmed`. A POCSAG or FLEX capcode already accepted on the signal
counts on one decode only while its last counted decode is at most 5 min old
(`CONFIRM_WINDOW_MS`); older, the decode needs a pair or a real message body again. Pagers never
set `confirmedAcrossJobs`. Older cores send no `verdict`. The job is listed,
cancellable and deletable once ended, but `pause`/`resume` answer 409
`SCANNER_IDENTIFY_NOT_PAUSABLE` and `PATCH` 409
`SCANNER_IDENTIFY_NOT_EDITABLE`. Identify jobs are not kept across a core
restart; the last 50 ended ones stay listed.

Each target ends `identified` (this job's own trials decoded an identity),
`candidate` (a classification, a spectral score ≥ 0.5, or an identity decoded
earlier) or `unidentified`, with `result`: `protocol?`, `confidence`,
`identity?`, `metadata`, `discoveryId?`, `observationId?`, `measurements`
(`source: "track" | "spectrum"`, `centreHz`, `obwHz`, `peakDbfs`, `snrDb`,
`floorDbfs`, `dutyCycle`, `acf30?`, `acf60?`, `class`), `artefact?` (`dc`,
`spur`, `image` at once with no trial; `rfi` only after the wait found no
signal), `ended?: "window-moved"` (the window moved off the target; open
trials are `cancelled`) and `nearbyHz?` (see `signal-nearby` above).

**Ambient identify.** `ais`, `acars`, `vdl2` and `lora` have no probe
decoder: identify names them from a decoder that already runs there
(`ais-catcher`, `acarsdec`, `dumpvdl2`, `lora-meshtastic`). Identify never
starts, stops or retunes such a decoder. When a running, healthy, config-owned,
not suspended decoder of those types on the job's source (external-input
decoders never count) has a target frequency within the target's tolerance
(at least 1 kHz), the target gets one trial per protocol (at most 8):
`{ "protocol": "ais", "decoder": "ais-catcher", "mode": "ais-catcher",
"transport": "ambient", "outcome": "running" }`. Ambient trials hold no probe
and never delay probe trials. One ends `decoded` when that decoder's evidence
with an accepted identity pairs with the target's observation in the same
engine epoch before the deadline. Otherwise it ends `timeout`, `not-needed` or
`cancelled` like other trials. A protocol named in `protocols` with no covering
decoder is `unsupported` with reason `no-ambient-decoder`. An accepted ambient
identity makes the target `identified`, with the same rule as a probe decode.

A probe trial whose decoder cannot run ends `unsupported` with reason
`decoder-unavailable`: the binary fails to spawn (`ENOENT` or `EACCES`) or exits
with code 126 or 127, without a signal, before any output. Every other exit keeps
its previous outcome. No outcome value was added; `reason` is free text.
Since 2026-10-17: the probe pool remembers a decoder type found unavailable for 300 s
(`PROBE_UNAVAILABLE_MEMO_MS`); meanwhile identify plans that type's trials as
`unsupported`/`decoder-unavailable` without spawning, and a successful start of the
type clears it. `result.decodersUnavailable` lists the probe decoder types (`dsd-fme`,
`multimon-ng`, `direwolf`, `rtl433`, plus replay-only `acarsdec`, `dumpvdl2` and
`lora-meshtastic`; sorted, unique) that could not run during this
job; absent when none. A decoder that ran and heard nothing stays `no-sync`.

**Analog voice.** Identify can run a private `analog-demod` trial on live IQ
(`transport: "ambient"`) or captured IQ (`transport: "replay"`), even with live audio off.
It also reads the live demodulator's analog transmissions (`live-audio:transmission`).
These `analog-fm` and `analog-am` trials use decoder `live-audio` with
`transport: "ambient"` while running. On a match, `mode` gives the transmission's
modulation. Without a protocol list in the request, both are planned
whenever either one is scored (the classifier cannot tell FM from AM voice); with a protocol list,
only the analog protocols it names are planned (`planAnalogTrials`). A transmission matches a target when it is on the job's source, its
frequency lies within the target's tolerance (`max(1 kHz, bandwidth/2)`) and it is
open or ended no earlier than 30 s (`IDENTIFY_ANALOG_LOOKBACK_MS`) before the job
started; the core keeps the latest 32 (`IDENTIFY_ANALOG_MAX_TRANSMISSIONS`). `nfm` or
`wfm` answers `analog-fm`, `am` or `dsb` answers `analog-am`; other modulations are
no evidence. Outcomes: `decoded` once a matching closed transmission exists
and the newest one carried a CTCSS tone or a DCS code; `heard` when the matching
closed transmissions carried neither (a squelch opening was heard, nothing was
decoded; before the 2026-10-18 core this was `decoded`). `heard` is final and can also
come from `analog-demod`.

At the deadline, a `live-audio` trial with an open or pending match waits up
to 2,750 ms for a closed match, including the data gate delay. If nothing
matched at all, it reports `no-sync` if live audio covered the target at any
point. If live audio never covered it,
the standard core reports `not-needed` because it supplies the private live IQ
runner (`runLive`). A core without `runLive` reports `unsupported` with reason
`no-live-audio` in that case.

Since the 2026-10-18 core, a `live-audio` match ends only the target's other
waiting `live-audio` trials, and only when `exhaustive` is false. Probe runs,
pending runs and ambient trials of other decoders continue. The target finishes
when every trial has ended, so the job can still wait for digital trials. A digital decode keeps priority
and then no `analog` is reported (a classified digital discovery keeps its protocol; analog evidence
is supplementary and only appears in `result.analog`). Identify reads the same published
transmissions as WebSocket and Activity, so the activity hygiene rules below
([live-audio:transmission](#live-audiotransmission)) apply: a flapping or carrier-less squelch
opening is never evidence. If a matching transmission is still open at the deadline
or the tracker is holding back an opening that started by then (under the 500 ms
minimum), the trial waits up to 2,750 ms past that deadline. This fixed limit
(`IDENTIFY_ANALOG_SETTLE_MS`) allows 1,500 ms for merging, 250 ms for the
squelch hang and 1,000 ms for the data decode gate. A closed match that ended
by the deadline decides the trial immediately (`decoded` or `heard`). Without
one, the trial ends in `timeout` (never `no-sync`). Tone detection runs over every merged
segment, so a merged transmission gives the detector more audio, not less; a different speaker
with a different confirmed tone is a separate transmission. A matching transmission with a CTCSS tone or a DCS
code on a `commanded` or `relay` frequency makes the target `identified` with
protocol `analog-fm` (or `analog-am`), confidence `classified` and
`result.metadata.ctcssHz` when a CTCSS tone was heard; without a tone, or on an
`unverified` frequency, the target is `candidate` with the same protocol. Only tones
the transmission tracker reported are used. `result.analog`:

```json
{
	"source": "live-audio",
	"modulation": "nfm",
	"transmissions": 2,
	"transmissionId": "a3f1c2d4-1b2c-4d5e-8f90-123456789abc",
	"ctcssHz": 88.5,
	"dcs": null,
	"tuningTrust": "commanded"
}
```

Identify never starts or retunes live audio. The `live-audio` trial can use
transmissions you heard on the target in the last 30 s.
The 2026-10-17 core left the outcome and state lists
unchanged (`live-audio` and `no-live-audio` are values of the free-text `decoder` and
`reason`); the 2026-10-18 core adds the trial outcome `heard`. A client with a closed outcome map must
add it.

A decode counts only when all of these hold (fail closed):

- the decoder's reception `tuningTrust` is `commanded` or `relay`, never
  `unverified`. Its provenance binding must name the same source (a binding
  without a source, as for an external-input decoder, never counts), and the
  decode's frequency must lie within 1 kHz of one of the binding's targets.
- the decode carries its own frequency within 1 kHz of a decoder target. AIS
  channel `A` is 161 975 000 Hz and `B` is 162 025 000 Hz; a message without a
  channel does not count. ACARS without a frequency counts only for a decoder
  with exactly one target. A VDL2 frequency of 0 does not count.
- it is CRC-clean: ACARS `error` 0, AIS sentences that passed the checksum,
  dumpvdl2 frames as emitted, and Meshtastic packets from RF (never `viaMqtt`).
- the observation's track centre is within 1 kHz of the decode's frequency, so
  a wide track near a channel is never named by it.

The identity is attached on its second clean decode within one engine epoch.
Identity kinds are `ais-mmsi` (9 digits), `acars-reg` (tail), `vdl2-addr`
(`fromaddr`, else `icao`), `lora-node` (`from`) and `icao` (protocol `adsb`: a
readsb aircraft address, 6 lowercase hex digits). A readsb decode lies at its
placement's channel, else 1090 MHz, and reaches a track within 500 kHz of it. It
counts only with a CRC-proven address: SBS and JSON lines (readsb writes them only
from CRC-checked messages), or a Beast frame of DF11, DF17 or DF18 whose CRC-24
remainder is 0; any other Beast format, a CRC failure, a `~` non-ICAO address or
malformed data is no evidence. An unpaired readsb message is no evidence at all
(no observation, discovery or activity), so only an accepted address reaches the
scanner. The 2026-10-26 core adds the protocol `adsb` and the identity kind `icao`;
a client with a closed protocol or identity map must add them. Without a running decoder
of these types, or without tuning trust, identify behaves as before the 2026-10-16 core.

**Narrow digital trials.** When the target lies in a band-plan range of the
active region that lists a channel raster of at most 6 250 Hz, the plan includes
`nxdn48`, `dpmr` and `dstar` (unless `protocols` excludes them) even when the
track's width does not suggest them, each scored at least 0.3
(`IDENTIFY_NARROW_DIGITAL_MIN_SCORE`) before the band priors; a prior of 0 still
removes a protocol. That is at most 3 more trials and 2 more runs (`dstar` shares the
dsd-fme `auto` run). For an analog-looking 12.5 kHz track on a 6.25 kHz raster the
last narrow run ends about 10.6 s after the start, inside the default 15 s.

**Known protocol first.** A discovery's known protocol is its `protocol`
while its confidence is `decoded` and it has fewer than 2
(`KNOWN_PROTOCOL_MAX_MISSES`) consecutive misses. When identify resolves the target
to such a discovery, that protocol's run goes first (added as a trial when the track
does not suggest it, unless excluded, given a prior of 0 or without a probe mode);
every other trial still follows in the usual order. A known trial that ran its full
hold on a live transmission of the discovery and decoded nothing counts one miss; any
accepted decode on the discovery (identify, a job probe, an ambient decoder or a
replay) resets the count. After 2 misses the discovery plans as an undecoded one
until it decodes again. Misses live in memory only: they never change the stored
protocol or confidence, and a restart clears them. Scan job probes count misses and
decodes the same way, except that a protocol covered only by a probe's last mode
(`nxdn96` in dsd-fme `auto`) never takes a miss from a job, and sweep probes never
count misses (a hop cut cannot be told from an expired hold).

**Replay trials (IQ capture on).** With `scanner.iqCapture` on (see
[IQ capture on detection](#iq-capture-on-detection) below), identify takes over
up to 2 (`IDENTIFY_REPLAY_MAX_CAPTURES`) stored captures near the target (same
source, frequency within the tolerance and trust `commanded` or `relay`, or the same
observation), newest first; when the resolved track has none, it requests one and
waits up to 2 s for it. After its live runs, every probe protocol not decoded live
gets one replay run per capture, as trials with `transport: "replay"`, so a trial
list can hold a live and a replay trial for one protocol. A replay decode counts
like a live one (the same acceptance rule, in the capture's epoch). The captures are
discarded when the target reaches its result, on every path. A live decode of the
observation before its replay started discards the capture unreplayed.

#### IQ capture on detection

On by default in protected access mode. A transmission is identified even when
it ended before a decoder could run: the core keeps up to about 4 s of narrowband IQ
of it, replays that into the probe decoders off-air, records the result and deletes
the IQ at once. Config (`scanner.iqCapture`, config only; unknown keys are refused):

```yaml
scanner:
  iqCapture:
    enabled: true # default true
    maxTotalMb: 256 # 16 to 256 (the cap, 256 MiB)
    maxCaptureMs: 4000 # 500 to 4000, pre-roll included
    preRollMs: 500 # 0 to 2000 (the native ring)
    binaryPath: wavekit-iqcap
```

- **Scope.** `enabled: false`: no process, no file, no change anywhere. In
  legacy mode the key is not acted on and one info line says so. A missing binary
  turns capture off with one info log explaining how to build it (`make chan-build`);
  identify and the scanner work as before.
- **Capture.** One `wavekit-iqcap` process per IQ source (a second binary of the
  `wavekit-chan` crate, in the image) reads the spectrum engine's CU8 tap (no new
  fanout branch) into a full-rate ring of at most 2 s. The scanner requests a capture
  when a track surfaces and its discovery has no confirmed result for this
  transmission yet (below `decoded`, or `decoded` with a known protocol no live
  probe has confirmed on this observation), not on a spur or an image, inside the
  usable span; at most 6 per source per minute and 2 at once. The tool shifts the
  channel to baseband and decimates it to complex float32 (cf32) at the widest
  probe passband, from the pre-roll to the track's close (plus the tracker hang)
  or `maxCaptureMs`. The rate is 48 000 Hz, or 96 000 Hz when the band plan lists
  ISM at the capture or the track is an OOK burst (rtl_433 needs it for
  short-pulse sensors); the passband is the same. At most 1 536 000 B per capture
  at 48 kHz (4 s × 48 000 × 8 B) and 3 072 000 B at 96 kHz; the tool also accepts
  192 000 Hz (6 144 000 B), which no protocol uses yet. A rate is asked for only when the
  running tool lists it in its `ready` event and must come back in its `captured`
  event. The core starts the tool with `--rate-ack` (only then does it add those
  fields) and, if the tool refuses the flag, once more without it. An older tool
  gets an honest 48 kHz capture (counted in `GET /api/scanner/status` as
  `iqCapture.rateFallbacks`),
  and a file whose rate is not confirmed is dropped. A 48 kHz decoder and the
  analog trial get a faster capture brought to 48 kHz. Gaps are counted, never
  filled; a capture shorter than 100 ms is discarded.
- **Order.** capture → queue → replay trials → result → discard. A finished capture
  joins one FIFO replay queue per core. Its trials (at most 8,
  `IQ_REPLAY_MAX_TRIALS`) are the known protocol first, then the probe modes the
  captured track scores (narrow digital included), deduplicated. They run one at a
  time through the `replay` probe transport (`dsd-fme`, `multimon-ng`, `direwolf`,
  and `rtl433` for ISM: `rtl_433 -r cf32:- -s 48000` on the whole 47.4 kHz capture
  passband, and `acarsdec` for ACARS: AM at 48 kHz, 12 kHz audio; one block with
  acarsdec `error` 0 is that replay's decode), each fed the capture filtered to
  that decoder's probe channel shape,
  faster than real time (68× to 384× in the bench). At most one replay probe
  runs at once, costing 0.15 cores of `cpuBudgetCores`, at a priority below identify
  and above passive; it never preempts and is never preempted, and it needs no live
  spectrum engine. The first accepted decode is the result and ends the remaining
  trials; otherwise the result is "no decode" once every trial ended. The result is
  applied to the capture's observation in the capture's epoch (decode evidence, or
  the undecoded reason, and the known-protocol miss rule above), then the capture
  is deleted. A replay deferred by the CPU budget or guard waits in place for at most
  60 s.
- **Discard.** At its result; unreplayed when a live probe or identify decodes the
  observation first; 10 min (`IQ_CAPTURE_ORPHAN_TTL_MS`) after it finished when it
  never got a result (backlog, decoders unavailable); at once when its source's
  epoch changed during it, its file is missing, oversized or not ours, or its
  process failed (no replay, no verdict, no miss). At `maxTotalMb` a new capture is
  refused until the queue drains. Captures do not survive a restart.
- **Files.** `<scanner.storage.dir>/iq-captures/` (mode 0700), files
  `<uuid v4>.cf32` (0600), regular files only with no symbolic link on the way. The
  startup sweep removes only files matching that name grammar, owned by this user,
  and leaves anything else. Logs and bodies name no path, file name, capture id or
  frequency, only counts and codes. These captures are not the burst captures below
  and are not listed by any route.
- **Cost (measured on the reference Mac).** The tool takes 0.0002 cores with only the
  ring and about 0.06 to 0.14 cores with 2 captures active (2.048 and 2.4 Msps); the
  main-thread tap feed left the event-loop p99 at 2.06 ms (2.04 ms without it). Memory
  per source outside the file cap is about 11.4 MB at 2.048 Msps (the 8.2 MB ring,
  native and Node queues, the pipe).

#### GET /api/scanner/captures

Burst IQ captures (job option `capture`, [burst capture settings](engineering/scanner-rules.md#burst-iq-capture-fixtures)), newest first:

```json
[
	{
		"id": "cap_01ja2tc4j8k2m5n7p9q1r3s6tv",
		"createdAt": "2026-10-10T14:05:00.000Z",
		"jobId": "j_01JA2T6Q4M3XZ8R6V5W2NKD7QH",
		"sourceId": "rtl",
		"observationId": "o_01JA2TC3HZ5D7QW1N8R4T6Y0BK",
		"discoveryId": "d_01JA2T7B9S0KQ4M3XZ8R6V5W2N",
		"mode": "wideband",
		"role": "channelizer-golden",
		"protocol": "dmr",
		"identity": { "kind": "dmr-cc", "value": "1" },
		"decoded": true,
		"encrypted": false,
		"tuningTrust": "commanded",
		"sampleRateHz": 2048000,
		"centreHz": 446000000,
		"targetHz": 446056250,
		"stream": 1,
		"epoch": 12,
		"startSample": 81920000,
		"endSample": 92160000,
		"preRollClippedMs": 0,
		"postTruncated": false,
		"durationS": 5,
		"bytes": 20480000,
		"files": {
			"iq": "cap_01ja2tc4j8k2m5n7p9q1r3s6tv.cu8",
			"manifest": "cap_01ja2tc4j8k2m5n7p9q1r3s6tv.json"
		}
	}
]
```

#### GET /api/scanner/captures/:file

`<id>.cu8` (`application/octet-stream`) or `<id>.json`, the fixtures manifest
v2 entry (`application/json`). 404 `SCANNER_NOT_FOUND` for any other name.

```bash
curl -O http://localhost:9000/api/scanner/captures/cap_01ja2tc4j8k2m5n7p9q1r3s6tv.cu8
```

#### DELETE /api/scanner/captures/:id

**204**; 404 `SCANNER_NOT_FOUND`.

### Spectrum

Core spectrum service (waterfalls for the CLI, the web UI and the scanner).
DTOs in `packages/api-types/src/spectrum.ts`. Served whenever the core runs,
also with `scanner.enabled: false`.

#### GET /api/spectrum

```bash
curl http://localhost:9000/api/spectrum
```

**Response** (`SpectrumStatus`: `{defaultProfile, profiles, limits, subscribers, sources}`, abridged):

```json
{
	"defaultProfile": { "key": "10:512", "hz": 10, "bins": 512 },
	"profiles": [
		{
			"sourceId": "rtl",
			"key": "25:2048",
			"hz": 25,
			"bins": 2048,
			"isDefault": false,
			"clients": 1,
			"binCount": 1639,
			"binHz": 1000,
			"summariesPerFrame": 1,
			"effectiveHz": 20
		}
	],
	"limits": {
		"maxProfiles": 4,
		"hz": { "min": 0.5, "max": 25, "step": 0.5 },
		"bins": { "min": 128, "max": 2048 },
		"averaging": { "min": 1, "max": 32 },
		"backfill": { "maxMs": 10000, "maxFrames": 64, "maxBytes": 524288 }
	},
	"subscribers": 2,
	"sources": [
		{
			"sourceId": "rtl",
			"eligible": true,
			"engine": "running",
			"consumers": 2,
			"rbwHz": 1000,
			"fftSize": 2048,
			"floorDbfs": -92.5,
			"floorOccupied": false,
			"kByRange": [],
			"settleMode": "marker",
			"tuningTrust": "commanded",
			"warnings": [],
			"summaryBinCount": 1639,
			"summaryBinHz": 1000,
			"summaryHz": 20,
			"latestFrame": null
		}
	]
}
```

`SpectrumActiveProfile` (`profiles[]`): the profile `key`, `hz`, `bins`,
`isDefault`, `clients`, and from the latest summary `binCount`, `binHz`,
`summariesPerFrame` and `effectiveHz` (null before one). `SpectrumLimits`:
`maxProfiles` (`scanner.ws.spectrumMaxProfiles`), the `hz`/`bins` bounds, the
`averaging` bounds and the `backfill` bounds (window, frames, summed bytes).
`profiles[].key` carries the `:a<n>` suffix for an averaged profile.
`SpectrumSourceStatus` (`sources[]`): `eligible` and `reason?`
(`source-not-iq` | `source-removed`), the engine state and consumers, RBW,
floor, `k` per range, `settleMode`, `tuningTrust` (the tuning ledger's label of the
current epoch's newest block summary; `unverified` before its first block), `warnings`
(`untracked-retune` | `host-centre-mismatch`, with `deltaHz` and `at`), the summary
budget actually delivered (`summaryBinCount`, `summaryBinHz`, `summaryHz`),
`latestFrame` (at the default profile), `trustShadow?` and `lastError?`.

`trustShadow` (diagnostics, since 2026-11-11). Since 2026-11-12 the tuning ledger's
label is the engine's only label (the core's record of every tuning frame flushed to
the receiver, at the payload position it was flushed at, per connection: a block is
trusted only when the last frequency and sample-rate frames before it were flushed
on the same connection, the block starts at least the settle after them, no doubt
(untracked retune, host-centre mismatch, pipeline error, rate mismatch) was raised
since, and they name the block's own centre and rate). `agree` counts the block
summaries labelled; `ledgerStricter`, `ledgerLooser` and `mismatch` stay 0 and
`disagreements` empty (kept for the shape; before 2026-11-12 they compared the
engine's former label with the ledger's, each disagreement with `kind`, `at`,
`session`, `posA`/`posB`, both labels, centres and rates, `reason?` and
`doubtReason?`), and `retuneDelay`: per centre or
rate frame that changed the value, the payload from its flush to the first block
summary whose content shows the change (a carrier pattern moved by the expected
shift, or the spectrum changed by 6 dB on average): `count`, `p50Ms`, `maxMs`,
`p50Bytes`, `maxBytes` over the last 64 (null before the first; lower bounds, from
the detecting block's first byte), `maxMsUpper`, `maxBytesUpper` (upper bounds over
the same, to the detecting block's end: the change showed no later) and
`undetected` (a quiet band, another bin grid, a newer frame first, or nothing
within 5 s of payload), with `undetectedReasons` (since 2026-11-13; they add up to
`undetected`): `superseded` (a newer frame first), `unmeasurable` (no payload rate),
`session` (a reconnect first), `noReference` (no block before the flush to compare
with), `grid` (another bin grid: nearly every sample-rate change), `bracket` (a
scanner marker's test pattern) and `timeout` (nothing within 5 s of payload: a quiet
band). `unverifiedBlocks` (since 2026-11-13) counts the block summaries labelled
`unverified` by the first check that failed: the engine's own (`no-anchor`,
`upstream-loss`, `before-session`, `no-stream-map`, `session-ended`, `bad-range`,
`no-ledger`, `no-epoch-record`, `value-mismatch`: the block's centre or rate is not the
proven one, `hop-receipt`: a scanner hop's block not proven by the hop's own frame) or the
ledger's (`settling`, `doubt`, `no-receipt`, ...); at most 32 keys. `anchorWidenedBytes`
(since 2026-11-13): bytes the burst absorber lost while the engine read the ledger; each lost
byte widens where the engine places its samples instead of losing the map until a reconnect,
so blocks after the next proof are trusted again. `markerBoundaries` (since 2026-11-13): scanner
hops whose proof a detected test-mode marker moved earlier (from the frame plus the settle to
the marker). Diagnostics for the network settle; nothing reads it. Absent without a ledger.

Untracked-retune warnings carry two optional fields, absent on
`host-centre-mismatch`. `suspected`: `iq-byte-slip` (the vanished features reappear
mirrored about the centre: I and Q swapped; a label only: on U8 IQ the engine no
longer re-aligns the stream, it only reports the suspicion), `signal-change` (a
closed strong track ended and every vanished feature had a width-matched survivor
explained by it: centre within `max(1 bin, width/4)`, width in
`[width/2 - 2 bins, 2*width + 2 bins]`; no new epoch starts and the trust labels keep
their value; the decision can wait up to the track hang plus 2 blocks) or `external-control`
(anything else, typically another client retuning the receiver). `lastCommandAgeMs`:
milliseconds since this core's last tuner command on the source, null when none. The
warning list keeps every warning; the warn log line is limited to one per source per
60 s (`SPECTRUM_WARNING_LOG_INTERVAL_MS`) with a suppressed count. A strong
transmission ending no longer raises an `untracked-retune` with `deltaHz` null.

Spectrum detail above 2 048 bins. `scanner.ws.spectrumBinsCap` (config
only: `"auto"`, 2048, 4096 or 8192; absent means `"auto"`, so the parsed config
and its export are unchanged) caps the summary and client bins of every source.
`"auto"` runs one startup micro-benchmark (at most 200 ms wall, logged once as
`{ setting, cap, source, wallMs }`) and picks the largest of 8 192 and 4 096
whose measured cost, times 1.5, fits the budgets (summary traffic 512 KiB/s,
clone 10 ms/s, per-profile work 5 ms/s at the summary rate); 2 048 is the floor
and is never measured, and a failing bench gives 2 048. The Mac picks 8 192;
the measured cap on a Raspberry Pi 3 is 2 048. Block summaries cross the
worker boundary as lossless 16-bit half-dB integers (about 2 B per bin).

- `limits.binsCap` (`SpectrumBinsCapView`, optional; older cores omit it):
  `{ setting, cap, source }`, `source` `config` (a fixed setting), `measured`
  (the bench) or `fallback` (the bench failed).
- `limits.bins.max` is `min(cap, scanner.ws.spectrumSummaryBins)`. The summary
  budget `spectrumSummaryBins` accepts 512–8 192 (default 2 048 unchanged), so
  with the shipped config `limits.bins.max` stays 2 048 on every host and
  every subscribe, frame and limit is as before. An operator raises
  `spectrumSummaryBins` for more detail.
- A client may ask `options.spectrum.bins` up to 8 192; a value above the bound
  is clamped with `adjusted: ["bins"]`.
- Real detail above 2 048 bins also needs `scanner.detection.fftSize` ≥ 4 096
  at 2.048 Msps, where the `auto` FFT size is 2 048 (`binCount` is never
  upsampled; the actual count is in
  `summaryBinCount` and the frame's `binCount`).
- The default profile (`scanner.ws.spectrumBins`) keeps 128–2 048 and the
  default 512. Viewed-slice zoom is still gated.

An unexpected worker exit, fatal worker error or failed pipeline replacement
invalidates the engine and its cached live spectrum. Status reports
`engine: "error"` with `lastError`; stale summaries are not served as live.
Affected scanner jobs fail with `tuner-unavailable` and release resources
through normal teardown/recovery. Fresh demand waits for cleanup and can
acquire a new engine if the source still supports IQ; a now non-IQ source is
rejected. Existing clients may re-subscribe. There is no unlimited automatic
restart loop or general no-data watchdog.

#### GET /api/spectrum/occupancy

Hourly duty per 12.5 kHz bucket. Query: `sourceId`, `startHz`, `endHz`
(required; `endHz` above `startHz` by at most 2 GHz) and `sinceMs` (default
24 h, at most 168 h).

```bash
curl 'http://localhost:9000/api/spectrum/occupancy?sourceId=rtl&startHz=446000000&endHz=446200000&sinceMs=86400000'
```

```json
{
	"sourceId": "rtl",
	"bucketHz": 12500,
	"sinceMs": 86400000,
	"buckets": [
		{
			"startHz": 446050000,
			"dutyByHour": [0.02, 0.11, null],
			"observedMs": 7200000,
			"activeMs": 468000
		}
	],
	"top": [
		{
			"startHz": 446050000,
			"duty": 0.065,
			"observedMs": 7200000,
			"activeMs": 468000
		}
	]
}
```

400 `SPECTRUM_RANGE_INVALID` (`endHz` not above `startHz`, or the span above
2 GHz); 404 `SPECTRUM_SOURCE_NOT_FOUND` (no history for the source). Query
schema violations (a missing or unknown parameter, a negative Hz, `sinceMs`
below 1 or above 168 h) are rejected first with 400 `VALIDATION_ERROR`.

### Aircraft

ADS-B aircraft that readsb currently tracks. `identification` adds what is known about the
airframe and flight: registration, type, operator, country, database flags, the airline and
planned route of the current callsign (with `route.plausible`, false when the track disagrees),
and a photo with its photographer credit. It fills in
after the aircraft first appears and arrives as an `aircraft:update`. Field meanings are in
[ADS-B](ADSB.md#field-reference); sources and caching in
[ADS-B, Aircraft Enrichment](ADSB.md#aircraft-enrichment).

- `GET /api/aircraft`: `{ aircraft, stats, timestamp }` for every tracked aircraft.
- `GET /api/aircraft/stats`: the tracker statistics only.
- `GET /api/aircraft/:icao`: one aircraft by its 24-bit ICAO address in hex (`4B1808`); 404
  when it is not tracked.
- `GET /api/aircraft/info`: how the core enriches aircraft:
  `{ enabled, online, onlineFrom, persistent, localDb: { enabled, aircraft, updatedAt } }`.
  `onlineFrom` is `config` (from `aircraftInfo.online`) or `ui` (set with PUT). `aircraft` is
  the number of airframes in the local database (null without a store), `updatedAt` the ISO
  time of its last download (null before the first).
- `PUT /api/aircraft/info` with `{ "online": true }` turns the free online lookups on (or
  `false`: off again) without a restart; they are off by default, and off also stops lookups
  and a database download already under way. It answers the same body as GET. The choice is kept in
  `<stateDir>/aircraft-info.sqlite` and wins over the config until changed again. In protected
  mode it needs a signed-in device like other metadata changes; any other body is a 400.

The `aircraft` WebSocket channel pushes `aircraft:new`, `aircraft:update`, `aircraft:lost`
and `aircraft:stats`. Updates are throttled per aircraft to at most one per second: the first
after a quiet second is sent at once, later ones are coalesced and the latest state is sent when
the second ends. A callsign, squawk or emergency change is sent at once. A pending update is
dropped when the aircraft is lost; `aircraft:lost` carries the final state.

The trail is not repeated in every update. `GET /api/aircraft`, `aircraft:new` and
`aircraft:lost` carry the whole `trackHistory` (most recent first). An `aircraft:update` carries
`trackAppend`, only the points added since the previous update (most recent first), or no trail
field when the trail did not change. It carries the whole `trackHistory` instead when the core
resyncs it: for an aircraft it has no record of, after a trail reset, and once every 300 updates
sent for that aircraft. That is a count of updates, not a timer: there is no wall-clock bound (a
quiet aircraft resyncs rarely), and the callsign, squawk and emergency changes that skip the
one-second throttle count too. A client keeps the trail by putting `trackAppend` on top of the
trail it holds, and replaces it on `trackHistory` (an empty one clears it), keeping only points it
holds above the snapshot's newest point, which reached it ahead of the snapshot; load
`GET /api/aircraft` after subscribing and after a reconnect. The DTO is `AircraftUpdateData` in `packages/api-types/src/aircraft.ts`.

```json
{
	"type": "aircraft:update",
	"channel": "aircraft",
	"data": {
		"icao": "4B1808",
		"callsign": "WKA100",
		"position": { "lat": 48.81, "lon": -3.87 },
		"trackAppend": [
			{
				"lat": 48.81,
				"lon": -3.87,
				"altitude": 36000,
				"timestamp": 1793500001000
			}
		],
		"seen": 0.2,
		"messages": 4182,
		"firstSeen": 1793499100000,
		"lastUpdated": 1793500001000
	}
}
```

### Aircraft identity

`GET /api/aircraft-identity/:kind/:value` says which identifiers name the same aircraft. `kind` is
`icao`, `reg`, `callsign` or `flight`; a value that cannot be one of that kind answers 400. DTOs in
`packages/api-types/src/aircraft-identity.ts`; the rules are in
[Aircraft data link](AIRCRAFT-DATALINK.md#linking-aircraft).

```json
{
	"query": { "kind": "reg", "value": "N0WK01" },
	"icao": "0A0B01",
	"resolvedBy": "observed",
	"conflict": false,
	"links": [
		{
			"a": { "kind": "icao", "value": "0A0B01" },
			"b": { "kind": "reg", "value": "N0WK01" },
			"evidence": "observed",
			"source": "vdl2",
			"firstSeen": "2026-01-01T00:00:00.000Z",
			"lastSeen": "2026-01-01T00:20:00.000Z",
			"expiresAt": "2026-01-31T00:20:00.000Z",
			"count": 12
		}
	],
	"entityKeys": ["icao:0A0B01", "reg:N0WK01"],
	"timestamp": 1767226800000
}
```

- `icao` is set only for an ICAO address (`resolvedBy: "self"`) or a registration with one live
  link to an ICAO address: an `observed` one first, else a `database` one (`resolvedBy` says
  which). A callsign or a flight number always answers `icao: null` with its links.
- `database` links come from aircraft enrichment: the local aircraft database or an online airframe
  lookup gave the ICAO address that registration (`source: "database"`).
- `conflict` is true when a registration has live links to two ICAO addresses; `icao` is then null.
- `entityKeys` are the Activity entity keys of the aircraft (`GET /api/activity?entityKey=…`). A
  registration that resolves to another address, or to none because of a conflict, is not among an
  address's keys.
- In memory only: links are learnt again after a restart.

### Vessels

AIS vessel current state. In memory only: no position history, cleared
on restart. DTOs in `packages/api-types/src/vessels.ts`. Vessels unheard for
15 minutes expire; at 5,000 vessels the least recently heard is evicted. Live
updates on the [`vessels` channel](#vessels-channel).

AIS NMEA input is checksum-checked: a sentence is accepted only when the
XOR of the characters between `!` (or `$`) and `*` equals the two hex digits
after `*` (either case) and nothing follows them. A failing sentence, fragment
or not, is dropped before reassembly, counted in the decoder's `stats.errors`
(see `GET /api/decoders/:id`) and logged at debug level at most once a minute;
a good copy of a dropped fragment still completes its group within 2 s.
AIS-catcher's JSON output is not affected. The checksum count is not a separate
field of the decoder status (only `stats.errors`); it appears in the debug log.

AIS radio channel: a `ship` decoder output (`decoder:output` and the stored
Activity reception) carries `channel`, `A` or `B`, from NMEA field 4 or
AIS-catcher's JSON `channel`; a multi-sentence message takes it from its first
fragment, and the key is absent when the channel is unknown. It sets the
reception's provenance frequency: A is 161.975 MHz, B 162.025 MHz (see
[Provenance](#provenance)). From the 2026-10-16 core `VesselState.channel` carries it too (see
below).

AIS types 4, 9 and 21: on the NMEA path a base station report (type 4), a
SAR aircraft report (type 9) and an aid-to-navigation report (type 21) decode to
a position; a longitude of 181 or a latitude of 91 means no position. A short
payload drops only the fields whose bits are missing. Type 9 also gives
`altitudeM` (0–4094 m; 4094 means 4094 or higher; 4095, not available, is
omitted) and `sog` in whole knots (0–1022). Type 21 gives `aidType` (ITU-R
M.1371 aid type 0–31), the name with its extension (at most 34 characters),
`virtualAid` and `offPosition` (only when the report's UTC second is 0–59). The
AIS-catcher JSON path reads the same fields from `alt`, `aid_type`,
`virtual_aid` and `off_position` and validates each field on its own: a field of
the wrong type or out of range is dropped and the rest of the ship is kept.
These four JSON key names follow AIS-catcher's naming but have not been checked
against a real AIS-catcher sample. Types 4, 9 and 21 were already stored as full
Activity rows (never coalesced).

#### GET /api/vessels

`VesselListResponse`: `{ vessels, stats, timestamp }`, most recently heard
first. A `VesselState` has the zero-padded 9-digit `mmsi`, `vesselClass`
(`A`, `B`, `base-station`, `aton`, `sar`, `unknown`), static and voyage
fields (`name`, `callsign`, `imo`, `shipType`, `destination`, `eta`,
`draught`; null until received), `position` (`{lat, lon, at}` or null),
`cog`, `sog`, `heading`, `navStatus` (null for the AIS "not available"
values), `messageTypes`, `messageCount`, `decoderId`, `firstSeen`, `lastSeen`
and `lastStaticAt`.

Optional fields added on 2026-10-16, always set by the current tracker (null when unknown):

- `channel` — `A` or `B`, from the newest message that carried a channel; a
  message without one keeps the last.
- `aton` — `{ aidType, virtual, offPosition }` (each nullable) from the newest
  type 21, only for class `aton`; null for every other class.
- `altitudeM` — SAR aircraft altitude in metres from the newest type 9 (0–4094,
  4094 meaning 4094 or higher), only for class `sar`; null otherwise.

A vessel classed `base-station` (it sent type 4 or 11) has `aton` and
`altitudeM` null even if it also sent type 21 or 9. Values out of range are
stored as null.

#### GET /api/vessels/stats

`VesselTrackerStats`: `vesselCount`, `withPosition`, `withName`, `byClass`,
`messagesProcessed`, `messagesPerSecond` (60 s average), `lastMessageAt`,
`latestMmsi`, `expiredTotal` and `timestamp`.

#### GET /api/vessels/:mmsi

One `VesselState`. 1–9 digits are zero-padded. 400 `VALIDATION_ERROR` for
anything else; 404 `{ error, code: "VESSEL_NOT_FOUND", mmsi }` when the
vessel is not tracked.

### APRS

APRS station, object and item current state from the `direwolf`
decoders. In memory only: no position history, cleared on restart. DTOs in
`packages/api-types/src/aprs.ts`. A digipeated copy (same source, destination
and info within 30 s) only raises `digipeatedCopies`. Entities unheard for
2 hours expire; at 2,000 the least recently heard is evicted. A killed object
or item is removed at once. Live updates on the [`aprs` channel](#aprs-channel).

#### GET /api/aprs/stations

`AprsStationListResponse`: `{ stations, stats, timestamp }`, most recently
heard first. An `AprsStation` has `key` (the Activity entity key:
`callsign:<CALL[-SSID]>` upper case with `-0` omitted, `aprs-object:<name>` or
`aprs-item:<name>`), `kind` (`station`, `object`, `item`), `callsign` (for
objects and items: the station that last reported it), `name` (objects and
items), `position` (`{ lat, lon, at }` or null), `altitudeFt`, `courseDeg`,
`speedKn` (knots), `symbol` (table and code), `comment`, `status` (stations
only), `weather` (`temperatureF`, `humidityPct`, `pressureMbar`,
`windSpeedMph`, `windDirectionDeg`, `rainLastHourIn`, `at`, or null), `path`,
`lastDataType`, `killed`, `packetCount` (unique packets), `digipeatedCopies`,
`decoderId`, `firstSeen` and `lastSeen`. Fields a report does not carry are
never cleared.

`path` is in TNC2 text form. From the 2026-10-16 core the direwolf adapter keeps the AX.25
has-been-repeated bit: the last digipeater that repeated the packet ends with
`*` (`["W1AW*", "WIDE2-1"]`), as direwolf prints it; source and destination never
carry it. A path without `*` was heard directly, which the
[station estimate](#get-apistationestimate) weighs higher.

#### GET /api/aprs/stats

`AprsTrackerStats`: `stationCount`, `withPosition`, `byKind`,
`packetsProcessed`, `duplicatesDropped`, `invalidPackets`, `packetsPerSecond`
(60 s average of unique packets), `lastPacketAt`, `latestKey`, `expiredTotal`
and `timestamp`.

#### GET /api/aprs/stations/:key

One `AprsStation` by its exact key (`callsign:N0CALL-9`). 400
`VALIDATION_ERROR` for a malformed key; 404
`{ error, code: "APRS_STATION_NOT_FOUND", key }` when it is not tracked.

### Mesh

Meshtastic node current state from the `meshtastic` decoder output. In
memory only: no position history, cleared on restart. DTOs
in `packages/api-types/src/mesh.ts`. Nodes are keyed by the packet's `from`
(never `to` or the broadcast address). Copies of an already heard
`(from, id)` packet within 60 s are flood copies: they only raise
`duplicateCopies`. Nodes unheard for 4 hours expire; at 1,000 nodes the least
recently heard is evicted. Live updates on the [`mesh` channel](#mesh-channel).

Device telemetry and neighbour links are decoded from unique packets only
(after the `(from, id)` dedupe). TELEMETRY_APP (port 67) `device_metrics` set the
sending node's `telemetry`; other telemetry variants are recognised and ignored.
NEIGHBORINFO_APP (port 71) reports replace the sending node's `neighbours` when the
report's `node_id` equals the packet's `from` (otherwise the packet counts in
`invalidPackets`). A malformed telemetry or NeighborInfo payload counts in
`decodeErrors` and leaves `telemetry` and `neighbours` unchanged; as a unique packet
it still creates or updates the node (counters, `lastSeen`, radio metadata) and sends
`mesh:update`.
Both fields are optional: older cores omit them.

#### GET /api/mesh/nodes

`MeshNodeListResponse`: `{ nodes, stats, timestamp }`, most recently heard
first. A `MeshNode` has `nodeId` (`!` plus 8 lowercase hex digits), `key`
(`node:<nodeId>`, the Activity entity key), `nodeNum`, the NODEINFO fields
`longName`, `shortName`, `hwModel`, `role`, `isLicensed` (null until
received) and `lastNodeInfoAt`, `position` (`{ lat, lon, altitudeM, at, fixAt }`
from the latest valid POSITION, or null; `at` is the receive time, and `fixAt`
(optional, absent on older cores) is the sender's GPS fix time
(`Position.time`) as ISO when it lies between 7 days before and 60 s after `at`,
else null), `snrDb`, `rssiDbm` and `hopsAway` of the
last unique packet (null when unknown), `viaMqtt`, `packetCount` (unique
packets), `duplicateCopies`, `portnums` (unique packets per port, at most 64
keys, later ports count under `other`), `lastPortnum`, `decoderId`,
`firstSeen` and `lastSeen`, and from the 2026-10-16 core:

- `telemetry`: `{ batteryPct, powered, voltageV, channelUtilizationPct,
airUtilTxPct, uptimeS, at }` from the node's latest device metrics, or null.
  A `battery_level` above 100 means `powered: true` and `batteryPct: null`; an
  absent metric is null; `at` is the packet's receive time. Values are reported
  as sent, not rounded: `voltageV`, `channelUtilizationPct` and `airUtilTxPct`
  are float32 values widened to a double (3.7 V arrives as
  `3.700000047683716`), so clients should round them for display (6
  significant digits stay within float32 precision). `snrDb` in `neighbours`
  is float32 too.
- `neighbours`: `[{ nodeId, snrDb, at }]` from the node's latest NeighborInfo
  report, sorted by `nodeId`, at most 32; a node listed twice in one report is
  one entry with its best SNR (a known SNR beats null). `nodeId` may be a node
  this receiver has not heard. Entries older than 4 hours are dropped on cleanup
  (and the node is sent as `mesh:update`).

#### GET /api/mesh/stats

`MeshTrackerStats`: `nodeCount`, `withPosition`, `withName`,
`packetsProcessed`, `duplicatesDropped`, `invalidPackets`, `decodeErrors`,
`packetsPerSecond` (60 s average of unique packets), `lastPacketAt`,
`latestNodeId`, `expiredTotal`, `telemetryPackets` and `neighbourReports`
(since 2026-10-16: applied telemetry and NeighborInfo packets) and `timestamp`.

#### GET /api/mesh/nodes/:nodeId

One `MeshNode`; the id matches case-insensitively. 400 `VALIDATION_ERROR` for
a malformed id; 404 `{ error, code: "MESH_NODE_NOT_FOUND", nodeId }` when the
node is not tracked.

### Coverage

Receiver coverage per bearing: the farthest ADS-B and AIS position heard
in each 1° bearing bucket from the station location (`station.lat`/`station.lon`,
see [Station](#station)) over the last 24 hours. In memory only: it starts empty
after a restart. DTOs in `packages/api-types/src/coverage.ts`. Inputs are the
aircraft and vessel trackers; one aircraft or vessel counts only when its
position time advances (a new position report), so repeated messages without a
new position count once.

Range is the haversine distance (R = 6,371,000 m), bearing the initial
great-circle bearing in degrees true, bucket = floor (bucket `b` covers
`[b, b + 1)`). Each protocol keeps 24 hourly slots × 360 buckets; a query takes
the farthest per bearing over the current and previous 23 hours. A position is
rejected, and counted in `rejected`, as `no-station` (no station location),
`invalid-position` (non-finite, out of range, or exactly (0, 0)), `stale` (older
than 60 s, or more than 60 s ahead of the clock, when observed) or `too-far`
(more than 500 km).

#### GET /api/coverage

Optional `protocol=adsb|ais` filters `protocols`; any other value is 400
`VALIDATION_ERROR`. `Cache-Control: no-store`.

**Response** (200) `CoverageResponse`: `available`, `reason`, `station`
(`{ lat, lon }` or null), `windowHours` (24), `bearingStepDeg` (1), `protocols`
(per protocol: `sectors` — only buckets with data, by bearing, each
`{ bearingDeg, maxRangeM, lat, lon, at }` — `maxRangeM` over the sectors or
null, and `accepted`, positions accepted in the window), `rejected` (counts
since start by reason) and `timestamp`. Without a station location the answer is
still 200:

```json
{
	"available": false,
	"reason": "no-station-location",
	"station": null,
	"windowHours": 24,
	"bearingStepDeg": 1,
	"protocols": [],
	"rejected": {
		"invalid-position": 0,
		"too-far": 0,
		"stale": 0,
		"no-station": 12
	},
	"timestamp": "2026-10-16T12:00:00.000Z"
}
```

Access is the same as the other read routes (`GET /api/vessels`,
`GET /api/mesh/nodes`).

### Storage

#### GET /api/storage

Sizes of the directories and files WaveKit writes, without their paths:
no response field carries a filesystem path. DTOs in
`packages/api-types/src/storage.ts`. `HEAD` is supported; `Cache-Control:
no-store`. Access is the same as the other read routes. A report is cached for
30 s (`cachedUntil` = `generatedAt` + 30 s) and concurrent requests share one
report. A failure answers 500 `{ error, code: "STORAGE_REPORT_FAILED" }` and is not
cached.

**Response** (200) `StorageReport`: `generatedAt`, `cachedUntil`, `filesystem`
(`totalBytes`, `freeBytes`, `availableBytes` of the filesystem holding
`stateDir`; `availableBytes` is what WaveKit's user may use; null when `statfs`
failed or did not answer in time), `areas`, `kept`, `lowSpace` and `count`.

Areas, in this order (`access` and `logs` are omitted when not configured; an
area with no path, such as `digital-voice-wav` without a recording dsd-fme, reports
`exists: false`):

| `id`                | `class`     | What                                                                                                              | `cap`                                    |
| ------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `activity`          | `automatic` | The Activity store (`<stateDir>/activity`)                                                                        | Resolved `activity.retention.maxDbBytes` |
| `scanner-evidence`  | `automatic` | Scanner evidence (`scanner.storage.dir`, default `<stateDir>/scanner`), minus any dsd-fme WAV directory inside it | `scanner.storage.maxRecordingsMb`        |
| `iq-captures`       | `automatic` | [Named IQ captures](#named-iq-captures) (`<stateDir>/iq-captures`)                                                | The capture quota (`quotaBytes`)         |
| `digital-voice-wav` | `other`     | Per-call WAV directories of the dsd-fme decoders that record                                                      | null                                     |
| `bandplans`         | `state`     | Band-plan state                                                                                                   | null                                     |
| `operator-data`     | `state`     | Operator data and the recording keep store (`recording-keeps.json`)                                               | null                                     |
| `access`            | `state`     | Private access state (protected mode only)                                                                        | null                                     |
| `decoder-overrides` | `state`     | Decoder band overrides and decoder settings (`decoder-settings.json`)                                             | null                                     |
| `station`           | `state`     | The station UI layer (`station.json`)                                                                             | null                                     |
| `logs`              | `other`     | `logging.dir` (only when set)                                                                                     | null                                     |

`automatic` areas are bounded by WaveKit (caps, age); `state` is small operator
state that is never pruned; `other` grows without WaveKit pruning it (the
operator manages it). Each area has `bytes` (apparent `lstat` size of regular
files; symlinks are counted, not followed), `files`, `exists`, `partial`,
`partialReason`, `cap` (`{ bytes }` or null when WaveKit does not cap it) and
`retention`. `scanner-evidence` also has `parts` (since 2026-11-23): the same bytes
and files split by the scanner storage folder that holds them, in this order, each
`{ id, bytes, files, exists, boundedFiles, bounds: { maxBytes, maxAgeMs, maxFiles }, overBound }`
(`boundedFiles` is what `maxFiles` counts, in its prune's unit: the quarantine's WAVs,
each of which has a JSON sidecar beside it; every other part's `files`):

| `id`         | Folders                                                        | `bounds`                                                         |
| ------------ | -------------------------------------------------------------- | ---------------------------------------------------------------- |
| `recordings` | `recordings/` and `.analog-operations/` (analog file metadata) | `maxRecordingsMb` MiB, `maxAgeDays` days                         |
| `quarantine` | `quarantine/` (reversible noise discards)                      | 500 MiB, 7 days, 20,000 WAVs (the noise quarantine's own bounds) |
| `journal`    | `journal/` (observation journal)                               | `maxJournalMb` MiB, `maxAgeDays` days                            |
| `captures`   | `captures/` (burst IQ captures)                                | `maxCapturesMb` MiB                                              |
| `evidence`   | `evidence/` (per-discovery spectra and IQ snippets)            | `maxEvidenceMb` MiB, `maxAgeDays` days                           |
| `engine`     | `engine/` (learned receiver state)                             | none                                                             |
| `other`      | Everything else: state files at the root and any other folder  | none                                                             |

The settings are `scanner.storage.*`; a bound is null when nothing applies it, and
every bound is null while the scanner is not running. The parts' sums equal the
area's (pre-migration backups stay excluded from both). `overBound` is true when
the bytes `maxBytes` counts exceed it or `boundedFiles` > `maxFiles` (exactly at a bound is within it),
null when neither is set or the area is `partial` (its totals are then lower
bounds). `maxBytes` counts the bytes the bound's own admission counts: for
`recordings`, the discovery folders' files under `recordings/` and every file of the
analog operations (intent, receipt, facts sidecar, staging folder, cleanup marker),
not the crash residue set aside in `.analog-operations/.set-aside/` nor stray files,
so `bytes` may exceed `maxBytes` while `overBound` is false (space reserved for a
recording still being written is not on disk and not counted); every other part
counts all its `bytes`. The area `cap` stays `maxRecordingsMb`: the recordings part's bound, not
a bound of the whole folder. `retention` is set on `activity` only (null elsewhere, and null when
Activity is disabled or its stats fail): `policy`, `effective`, `maxRows`,
`maxDbBytes`, `maxAgeMs`, `rows`, `oldestReceivedAt`, `shares` (at most 64) and
`sharesTruncated`, from the store's own stats, not from the scan. A file is
counted in one area only. Directories are compared by real path at each report
(symlinked parents and case aliases resolve to the same directory): one that
another area's walk reaches (for example `logging.dir` inside
`<stateDir>/activity`, or one dsd-fme WAV directory inside another) is left out
of the outer area, and two areas configured with the same directory count it in
the later one; the earlier still reports `exists: true` with 0 bytes. A
directory reached only through a symlink is not inside: the walk counts the
link, not its target. The scanner-evidence `cap` is null when the scanner is not
running.

Sizes come from a background count of the areas, not from a walk inside the
request. A report starts a count when the last one is older than 30 s (or the
areas changed) and serves the last finished count at once; it waits for the
count, at most 2,000 ms (`statfs` included), only when an area has no finished
count yet or the last count is older than 120 s. A failed count keeps the
previous one served; a failed first count answers 500. The core starts the
first count at startup, so a report shortly after it usually serves finished
sizes already. When the areas change while a count runs, the new count starts
when that one finishes and its file-system calls drain, and meanwhile the areas
the previous count holds (same id and paths) are served from it.

`count` (since 2026-11-24; absent from older cores) says how old the sizes are:
`countedAt` (when the served count finished, null while no area is served from
a finished count), `ageMs` (`generatedAt` minus `countedAt`, null with it) and
`refreshing` (a count is running). A report built while a count runs is shared
only until it finishes, so requesting again after it finishes returns the new
sizes. Before the first count of an area finishes, the report serves the
count's progress: finished areas as counted, the rest `partial` with
`time-limit` (0 bytes and `exists: false` for areas not reached yet); asking
again once `refreshing` is false clears it. A served count older than 120 s
(30 s before a refresh starts, at most 60 s of count, 30 s of report cache)
whose refresh did not finish within the 2,000 ms marks the areas it serves
`partial` with `partialReason` `stale` (since 2026-11-24): their sizes were
exact when counted and may be higher or lower now, and `overBound` is null. A
50,000-file state tree is counted completely.

One count is bounded: 200,000 entries, depth 16, 60 s wall time and 2
filesystem calls in flight (1 after a `statfs` that did not answer in time), so
it never holds more than half of the core's filesystem thread pool; a report's
`statfs` is one more call. When a bound is reached the current area is
`partial` with `partialReason` `entry-limit`, `depth-limit` or `time-limit`,
and every later area is not counted: it reports `exists: false`, 0 bytes, 0
files and the same reason. The first reason wins. A permission error is
`permission`, any other error except a missing path is `io-error`; a missing
path is `exists: false` and not partial. A partial area's `bytes` and `files`
are lower bounds, except with `stale`.

`kept` reports the recording keep store in protected mode:
`{ "state": "ready", "recordings", "bytes", "maxRecordings": 2000, "maxBytes": 536870912 }`
(each file counted at its size when kept; no filesystem access), `{ "state": "loading" }`
or `{ "state": "failed" }` (every recording protected, no counts). Legacy mode reports
`null`; read null as "not reported". (Before 2026-11-23 the route sent `kept: null` in
every mode.) `lowSpace` describes the only automatic low-space behaviour:
`policy` is `scanner-evidence-stops-writing` (scanner evidence stops writing when
the available space is below `scanner.storage.minFreeDiskMb`), `minFreeBytes` is
that threshold in bytes (null without a scanner) and `state` is `low` when
`filesystem.availableBytes` is below it, `ok` when not, `unknown` without either.
WaveKit does not shorten any retention because space is low; the report only
states the configured caps and retention.

### Operator data

Protected mode only (404 in legacy mode). Saved frequencies, shared preferences and command
usage that every paired browser shares, stored in the state directory.

- `GET /api/operator-data`: the whole store.
- `POST /api/operator-data/saved-frequencies`, `PUT` and `DELETE
/api/operator-data/saved-frequencies/:id`: manage saved frequencies. A saved frequency is
  `{ name, frequencyHz, mode, bandwidthHz, tone, group?, centre? }`; `centre: true` ("Tune as
  centre") asks clients to recentre the receiver on it when recalled, whatever their Click to tune
  setting. Leave it out for no preference (`false` is stored as sent); changing it is a change
  like any other field and moves the revision. Downgrade note: the store schema is strict and has
  no version bump for `centre`, so an older core refuses a store that holds it.
- `PATCH /api/operator-data/preferences`: change preferences.
- `POST` and `DELETE /api/operator-data/command-usage`: record or reset command-palette
  usage.

Writes take the normal protected mutation admission (session, CSRF, Origin). The
`operator-data` WebSocket channel sends `operator-data:snapshot` on subscribe and
`operator-data:updated` after each change. The DTOs are in
`packages/api-types/src/operator-data.ts`; the design is in the
[operator data specification](specs/operator-data/design.md).

Every write sends `expected`, the token of the snapshot it is based on:
`{ "storeId": snapshot.storeId, "revision": snapshot.revision }` from
`GET /api/operator-data`. Error bodies are `{ error: "OperatorDataError", code,
message, details?, fields? }`, all in the strict `operatorDataErrorDtoSchema`. A 400
`OPERATOR_DATA_INVALID` and a 428 `OPERATOR_DATA_PRECONDITION_REQUIRED` (no `expected`) carry
`fields: [{ field, expected }]` (1 to 8 entries; no other code has `fields`), the same shape as every other route's 400: the field that failed
(`expected`, `frequency`, `frequency.bandwidthHz`, `set.units`, the path `id`,
or `body` for the body as a whole) and what it accepts, never a submitted value.
A 409 `OPERATOR_DATA_CONFLICT` carries `details.current`, the token to retry with.

After an unclean stop the store's writer lock is reclaimed automatically; a lock
held by another live core is never taken and the store answers unavailable. See
[After a crash or power cut](DOCKER-SETUP.md#after-a-crash-or-power-cut).

### Config export

`GET /api/config/export` downloads the effective configuration (the YAML
file, `WAVEKIT_` environment overrides and defaults, as validated at startup)
as redacted YAML: `Content-Type: application/yaml; charset=utf-8`,
`Content-Disposition: attachment`, `Cache-Control: no-store`, with a first
comment line naming the WaveKit version and saying the export is redacted.
Export only: there is no import.

While `CONFIG_EXPORT_REQUIRES_ACCESS` is true the route exists only in protected
mode and re-authorizes every request like the other operator routes (an
authenticated session or device; a denial keeps the access code-only body). In
legacy mode it is not mounted (404).

Redaction fails closed. `access` is reduced to `{ mode }`. A value whose key
(any path segment) matches `/(key|psk|secret|passw|token|cred|auth|cookie|cert|salt)/i`
becomes `"<redacted>"` whatever its type or depth (numbers too: dsd-fme numeric
keys). The 2026-10-16 core exempts six exact paths outside decoder options that the pattern
matches only by accident. Each is a number (or number array) in the schema
whose meaning is a frequency, margin or limit:
`decoders.*.band.targetsHz`, `tunerRelay.commandHistoryLimit`,
`liveDemod.autoMarginDb`, `scanner.detection.faTargetPerMhzMin`,
`scanner.detection.ppmMargin` and `scanner.ws.spectrumMaxProfiles`. They are
kept only while the value is a finite number or an array of finite numbers.
Anything else at those paths stays redacted. `station.lat`, `station.lon` and `station.altM` are redacted. Inside
`decoders[].options` a key is exported only when the type's option schema
declares it and a descriptor documents it (see `GET /api/decoders/types`);
other keys are dropped and only their number is reported, as
`"<unknown-options>": n`. A kept option string must be allowlisted
(`CONFIG_EXPORT_OPTION_ALLOWLIST`) and a member of the option's enum or literal
set; a kept number must be a closed-set member or on a reviewed per-type numeric
allowlist; an option the type describes as `secret: true` is redacted whatever
its value. Outside options a string is kept only at
`CONFIG_EXPORT_KEPT_STRING_PATHS` (ids, types and similar) or when the config
schema limits it to a closed set (enum or literal), and numbers and booleans
only where the schema declares that type, so host names, URLs, file paths,
names and callsigns are redacted. `tuner.bandGain` follows the same rule: its
ranges, gains (or `keep`) and `applyToMyTuning` are exported and each entry's
free-text `label` is redacted. Runtime overrides are not exported, so a table
saved with `PUT /api/tuner-band-gain` (`<stateDir>/tuner-band-gain.json`) is
not in the export, which shows the YAML section. The lists live in
`packages/api-types/src/config-export.ts`. The body is at most 256 KiB; larger
is 500 `CONFIG_EXPORT_FAILED`. Without a config provider the route answers 503
`CONFIG_EXPORT_UNAVAILABLE`. Error bodies are `{ error: "ConfigExportError",
code, message }`. The redaction defaults (decision E2) were confirmed on
2026-10-16: protected mode only, fail closed by meaning.

### Recordings

A read-only inventory of WAV recordings (since 2026-10-16,
[spec](specs/web-gaps-8/requirements.md)). It covers WaveKit digital calls
(including scanner probes), eligible native dsd-fme calls and scanner
analog recordings. DTOs in `packages/api-types/src/recordings.ts`.
While `RECORDINGS_REQUIRES_ACCESS` is true both routes exist only in protected
mode; nothing is mounted in legacy mode (404). The inventory never writes,
renames, deletes or trims a file. Keep, unkeep and delete (since 2026-10-17,
[spec](specs/web-gaps-9/requirements.md)) are described below; trim and export
belong to the recording catalog, which stays gated.

#### GET /api/recordings

Re-authorized like the other protected operator routes; `Cache-Control:
no-store`; `Server-Timing: catalogue;dur=<ms>` gives the core time of the
listing. Query: `limit` (1–200, default 50), `cursor` (opaque, at most 512
characters), and these filters, all combined: `kind` (`dsd-fme-call`,
`dv-call`, `scanner-dv`, `scanner-analog`), `decoderId` (exact match), `kept` (`true` or
`false`), `discoveryId` (its own folder and every folder it owns through
merges), `talkgroup` and `source` (radio id; decimal digits), `minHz` and
`maxHz` (integer Hz, inclusive; only recordings with a known frequency match),
`channelHz` (integer Hz: recordings of that channel, their `frequencyHz` in
whole Hz equal to it) or `nearHz` with `toleranceHz` (integer Hz, 0 to
1,000,000, default 6,250: recordings whose `frequencyHz` lies within the
tolerance; `toleranceHz` without `nearHz`, or `channelHz` with `nearHz`, is a
400), `copies` (`true`, the default, or `false`: leave copies, items with a `copyOf`, out of the
listing and `matched`, except a Kept copy, which is never left out; `counts` still counts them; GET
by id, the file, Keep and delete ignore it; a core older than copies answers 400
`RECORDINGS_QUERY_INVALID` to the key, so a client sends it only once an answer showed
`counts.copiesTotal` or an item's `copyOf`),
`since` and `until` (ISO-8601 with a zone, inclusive, on `modifiedAt`) and `q`
(1 to 64 characters, case-insensitive, in the talkgroup, radio, decoder, kind,
local start time or frequency in MHz; never in the opaque id). The query is
checked strictly (unknown or repeated keys, `limit=10abc` or a malformed cursor
answer 400 `RECORDINGS_QUERY_INVALID`, with `fields` naming the parameter).

**Sorting and grouping by frequency**

- For individual recordings, use `sort=date` (default, newest modification first),
  `sort=frequency` (lowest measured Hz first) or `sort=duration` (longest first).
  Unknown values come last. Ties use the default date and id order.
- Request `GET /api/recordings?groupBy=frequency&sort=count` for one page of
  channels. The group orders are `latest` (default, most recent first), `count`
  (most recordings first) and `frequency` (lowest Hz first). Ties use increasing
  frequency, with null last. The usual `limit` and `cursor` page through `groups`.
  `items` is empty, `matchedGroups` counts all matching groups and `matched`
  counts all matching recordings. Without `groupBy`, both group fields are absent.
- Use the returned `frequencyHz` as `groupHz` to open a group, for example
  `GET /api/recordings?groupHz=446006250&sort=duration`. Use `groupHz=unknown`
  for the group with `frequencyHz: null`. Omit `groupBy` when opening a group.
  Pass the same search and filters to both requests. Start a new cursor when
  changing order or filters. On `recordings:changed` refetch both first pages.
- Where the active band plan defines a channel grid, the group key is the
  channel centre. For example, on the EU 2 m plan, 145611000, 145612400 and
  145612600 Hz all belong to 145612500 Hz, even when only one file remains.
  Within half a channel step of a range edge, the nearest visible channel
  wins on either side. For example, 466024900 and 466025100 Hz both reach
  the first French paging centre at 466025000 Hz. Paging and land mobile
  channels interleave throughout their shared coverage, so the nearest centre
  wins there too. Dedicated bands such as amateur 2 m use the narrowest
  visible plan. The scanner snaps within tolerance, then
  uses the nearest centre on the finest grid for readings outside tolerance.
  Refresh both views when the plan or region changes.
- Without a grid, a group starts at the lowest visible whole Hz and includes
  readings up to 1,562 Hz above that fixed point. The next reading starts
  another group. This bounds the span even for a chain of offsets. Only this
  fallback key can move with the lowest member. It uses admitted recordings
  after the copies setting and before search and other filters.
  Individual items retain their own frequencies. `channelHz` still means exact Hz.
- All orders and groups read the same in-memory catalogue in one synchronous
  pass after the usual indexing wait. With `nearHz`, `matchedByChannel` counts
  matches by their measured whole Hz regardless of the order or page size.
- A group's `name` follows the signal menu (saved frequency, plan channel, then
  band). It is null if unnamed or at an unknown frequency. `count` is the sum
  of `analog`, `digital` (calls and scanner digital voice) and `data` (scanner
  analog files classified by Activity as paging, APRS or other data, including
  bursts). Unclassified analog files stay analog. `kept` counts protected items,
  `durationMs` sums known lengths, `unknownDurations` counts missing lengths
  and `latest` is the newest `modifiedAt`. All figures use matching items only.

A default recording page looks like this.

```json
{
	"items": [
		{
			"id": "dsd:0~20261016_141503_12345_YSF_1A3_GROUP_TGT_9_SRC_2301234.wav",
			"kind": "dsd-fme-call",
			"decoderId": "dsd-main",
			"discoveryId": null,
			"startedAtLocal": "2026-10-16T14:15:03",
			"modifiedAt": "2026-10-16T12:15:21.402Z",
			"bytes": 288044,
			"durationMs": 18000,
			"callType": "group",
			"talkgroup": "9",
			"source": "2301234",
			"frequencyHz": null,
			"key": "dsd~20261016_141503_12345_YSF_1A3_GROUP_TGT_9_SRC_2301234.wav",
			"ownerDiscoveryId": null
		}
	],
	"nextCursor": null,
	"scannedFiles": 1,
	"truncated": false,
	"scannedAt": "2026-10-16T12:16:00.000Z",
	"revision": 12,
	"indexing": false,
	"matched": 1,
	"counts": {
		"total": 1,
		"kept": 0,
		"bytes": 288044,
		"byKind": {
			"dsd-fme-call": 1,
			"dv-call": 0,
			"scanner-dv": 0,
			"scanner-analog": 0
		}
	},
	"truncatedBefore": null
}
```

- Default order: newest `modifiedAt` first, ties by id; follow `nextCursor` (null on
  the last page). Each item appears exactly once across pages. `matched` counts
  the items the filters select (cursor aside); `counts` covers everything listed
  whatever the filters (`total`, `kept`, `bytes`, `byKind`).
- `key` is the stable keep key (`dsd~<call name>` or `scan:<recordingId>`):
  unlike `id` it survives a renumbering of the dsd-fme directories.
  `ownerDiscoveryId` is the live discovery owning the folder (through merges),
  null when none does and for dsd-fme calls.
- `kind` `dv-call`: a digital voice call recording
  ([DIGITAL-VOICE](DIGITAL-VOICE.md#call-recordings)). Its `id` is
  `dsd:<n>~<name>` and its `key` `dsd~<name>`, as a dsd-fme call's;
  `decoderId` is the decoder named in the file name, null when it is not a
  current decoder. It is deleted like a dsd-fme call.
  The verified `call_end` link supplies `startedAt` (the decoder's UTC call
  start, including milliseconds) and `frequencyHz` (the channel in whole Hz).
  New calls keep the channel observed at the first parsed line. If dsd-fme
  buffered that line across a retune it can show the later channel. For older files,
  only the frequency already stored on that row is available. Missing values
  are null. A Kept file without its row has neither value.
  The frequency filters and MHz search include these calls. The WAV's
  `durationMs` measures saved audio, which may cover less than the call.
- `activityEventId` is the Activity row linked to the recording (a dsd-fme or
  `dv-call` call's `call_end` row, a scanner analog recording's `recording-change` row;
  `GET /api/activity/:eventId`), read at list time from memory; null when no
  row is known (no such row, the row was pruned, or Activity is off). Older
  cores omit it. See "Recording links" under Activity.
- A scanner analog file carries the same optional `content` code and `signal`
  (`startedAt` and `durationMs`) as its linked `recording-change` payload.
  Each is absent if the row lacks it or the link is unavailable. Neither is
  inferred from the receipt. The file's own start and duration include the
  audio before and after the detected signal.
- `cut`, `part`, `parts` (scanner analog recordings only; other kinds and older
  cores omit them): `cut` says why the file ended early, read from the file's
  own receipt: `scanner-moved` (the tuner moved under the file: a sweep hop,
  an operator retune or gain change, or a retune held longer than the IQ ring
  allows; or the trusted tuning run the file was recorded in ended),
  `duration-rollover` (the file reached its length limit; the transmission may
  continue in the next file), `source-lost` (the input stopped) or `shutdown`;
  null when the file was not cut short, or its receipt is missing, unreadable
  or names another reason. A retune cut whose receipt says no joined track was
  still on the air at it (`cutActive: false`: only the silent hang after the
  transmission was cut off) is null too; receipts written before that field
  keep `scanner-moved`. A receipt written after the file is indexed is read
  on a later pass while the file is under 5 minutes old. `part` (1-based) and
  `parts` number the files of a transmission split by roll-overs: the listed
  files of one observation in order (by the start stamp in their names when
  every name carries one, else in the order they were finished), chained while
  each file ended `duration-rollover`; a file that ended any other way closes
  its chain. Both are null for a file no roll-over chained to another (such as
  each of a relay's separate overs while it holds its carrier in one
  observation), and for an unknown one.
- `startedAt`, `observationId`, `speech`, `keptBy` (since 2026-11-16; older
  cores omit them): what the recorder knew when it finished a scanner analog
  file, read from its receipt. `startedAt` is the file's first sample (ISO,
  UTC; since 2026-11-25 the first sample written after the recorder's onset
  trim, which cuts open-squelch static to at most 150 ms before the carrier
  quiets; the cut is logged, not stored in the receipt); `observationId` the scanner observation it recorded (the roll-over
  parts of one transmission share it); `speech` the file's own speech reading,
  `heard`, `not-heard` or `unchecked` (not measured: a file classed by its
  tone, a receipt written before the field, any other kind); `keptBy` the
  recorder's reason for keeping it, its finish code as the recorder decisions
  report it (`prior-none`: no digital prior, kept at once; `own-tone`: its
  audio carried a CTCSS tone; `joined-decode`; `final`: kept at the end of its
  provisional hold). Older receipts can also carry `noise-evidence` for a file
  kept as a sample of channel noise. New noise samples go to the scanner's
  [quarantine](engineering/scanner-rules.md#noise-quarantine) outside the recordings list.
  Unknown speech reads `unchecked`. The other fields are null when unknown.
  Digital calls can also have `startedAt` as described above.
- `facts` (since 2026-11-23; older cores omit it): the facts sidecar the store
  wrote when it kept a scanner analog file (`RecordingFacts`, schema `version: 1`,
  stored beside its receipt in the operation folder, never listed or counted as a
  recording and removed with the file): `operationId`, `discoveryId` (the owner
  it was kept for), `observationId`, `frequencyHz` (whole Hz), `startedAt`,
  `endedAt` (start + `durationMs`), `keptAt`, `durationMs`, `finish` (`cut`, the
  store's cut reason; `keptBy`; `speechHeard`; `cutActive`) and `admission` (the
  recording admission's measured numbers and codes: `frequencyHz`, `reason`,
  `strength`, `branch`, `levelFrames`, `spreadDb`, `p10Dbfs`, `periodicShare`,
  `burstFrames`, `loudPitchShare`, `topSpreadDb`, `loudLevelDbfs`; null when the
  recorder passed none), optionally `noClearVoice` (since 2027-01-01; boolean: no clear
  voice was measured in the file; absent when not measured, for a digital signal and on older files.
  Absent also once a decoder named what the file holds. It describes the file for lists and never
  decides what is kept: a weak, distant voice can read true), plus `tone` (since 2026-11-23): the sub-audible tone the
  file was sent with, as the recorder's own CTCSS detector and DCS decoder
  measured it over the file's activity (both hear the same audio, low-passed at
  300 Hz): `{ "kind": "dcs", "code": "023", "polarity": "normal" }` when its DCS
  decoder confirmed a standard code over at least 0.75 s (read as the live path
  reads it: an inverted 023 is 047 normal; DCS wins when both answer), else
  `{ "kind": "ctcss", "hz": 88.5 }` (a standard tone, 67.0-254.1 Hz) when its
  CTCSS detector settled on one, or null when its detectors analysed at least
  2.75 s (CTCSS: ten analysis blocks) and 0.75 s (DCS) of the file's own audio
  and nothing tone-like was heard: no half-second block voted for or leaned on a
  CTCSS tone, no two consecutive DCS words matched (of any valid code, standard
  or not: a clean non-standard code reads absent, never null), and DCS word hits
  stayed at chance (fewer than 2, or fewer than one per 3 s analysed; noise hits
  about once per 13 s), at least ten of the CTCSS blocks were quiet (too quiet
  to hide a CTCSS tone sent at 250 Hz of deviation or more: the sub-audible band
  under a fifth of the weakest such tone's power, the 254.1 Hz one after the
  de-emphasis and the 300 Hz low-pass, so a tone would have been heard in them),
  and at most 2 blocks were not quiet, whatever the file's length (room for a
  keying edge and a squelch tail; a third non-quiet block reads absent). A quiet
  block only shows the tone was off during it: voice and receiver noise fill the
  band and a tone can hide under them, so a voiced recording almost always reads
  absent, and null means a carrier with (almost) nothing in the sub-audible band.
  Audio missing from the source (a gap the file fills with silence) is analysed
  like audio for the file's keep and class decisions but marked: a block holding
  any of it is never quiet, and a file with any reads absent, never null. A tone at 250 Hz of deviation or more keeps every block it fills from
  being quiet, so a file reads null only if such a tone filled at most 2 blocks
  (it was heard for under 1.25 s, in a file of any length). Absent when it
  measured less, when a tone or DCS word was heard but did not settle (a weak or
  broken-up tone, a standard DCS code too broken to confirm, a toned over joined
  to an untoned one), when fewer than ten blocks were quiet or more than 2 were
  not (speech or noise, even a short burst of it on a long carrier: a tone could
  have hidden under it), or when the file was kept for its own tone; and absent
  on older files. Null
  does not rule out a non-standard tone under 67 Hz (33-64 Hz: those tones are
  not checked), a tone set under about 120 Hz of deviation at 254.1 Hz or about
  80 Hz at 67 Hz (measured through the recorder chain, a toned block stays loud,
  never quiet, down to those levels), a tone on only for a
  moment, or a non-standard DCS code too broken to repeat two words. A
  non-standard code whose
  word is a rotation of a standard code's word (or of its complement) reads as
  that standard code, as on the live path (645 reads 526, 736 reads 263). Under
  the standard code set `polarity` is always `"normal"` today: every inverted
  standard code is the same bit stream as another standard code sent normal, and
  that normal reading is the one reported; `"inverted"` stays in the schema for
  a wider code set. A reader accepts a DCS tone without `polarity`; a core from before 2026-11-24
  rejects the `polarity` member (its schema is strict) and reads such a sidecar
  as no facts (fail closed; the file is still served). Null for older files, any
  other kind, and a sidecar that is missing, larger than 2 KiB, malformed or of
  another operation; the file is served the same either way. `txId` and
  `moreTxIds` (since 2026-11-24; absent on files kept before them): the
  transmission id (`tx_<ULID>`) open at the file's first sample, and the 1 to 7
  others open while the file was (never `txId` again; absent when none), so a
  file names at most 8 transmissions. Downgrade note: a core from before them
  rejects both members (its schema is strict) and reads such a sidecar as no
  facts (fail closed; the file is still served, and this version reads the
  facts again after an upgrade).
- `txId` (scanner analog recordings only, since 2026-11-24; other kinds and older
  cores omit it): the transmission open at the file's first sample, the facts'
  `txId`; null when the file has no facts or its facts name none. It is also a
  `GET /api/transmissions/:ref` ref.
- `copyOf` (scanner analog recordings only; other kinds and older cores omit it): the
  scanner marked this file a copy (a ghost: the same audio heard again on another frequency, see
  [copy detection](engineering/scanner-rules.md#copies-ghosts)) of the listed recording `key`, with the
  copy's own `evidence` (`intermod`, `off-raster`), from its copy mark (the scanner keeps the marks
  in memory, loaded at start from `<scanner.storage.dir>/copies/`). Null when it is not a copy, or
  when the named original is no longer listed or is itself a copy (the file is shown again).
  `counts.copiesTotal` (absent from older cores) counts the listed copies `copies=false` leaves
  out (a Kept copy is never left out, so never counted). A changed mark is taken at once and
  announced like any change.
- `frequencyHz` of a scanner recording is its channel frequency: the frequency
  of the discovery that owns it now, in whole Hz (rounded as the Activity row's
  `channel.frequencyHz` is). The two agree until a merge: the catalogue item
  follows the current owner, while the Activity row keeps the owner it had when
  the file was kept.
  With `nearHz`, `matchedByChannel` lists the matches per channel
  (`{ frequencyHz, count }`, count descending then frequency, at most 32): its
  counts sum to `matched` while 32 or fewer channels match.
- `kept` (optional in `@wavekit/api-types`; older cores omit it): true when
  the recording is kept, a delete of it is in progress, or the keep store is not
  usable (fail closed); read at list time.
- `id` is opaque and never a path: `dsd:<n>~<basename>` (n = the position of
  the recording directory in the inventory's source list, dsd-fme decoders
  sorted by id) or `scan:<recordingId>`. A configuration change can renumber
  `n`, so an old id may stop resolving; list again.
- `startedAtLocal` (local time, no zone) comes from the file name only when it
  is a real date and time; `durationMs` from the RIFF header of a plain PCM
  WAV, else null; `callType`, `talkgroup` and `source` from a dsd-fme name
  (digits only, else null). A scanner recording keeps the folder (and `discoveryId`)
  of the discovery it was made under; once that discovery is merged into
  another, even through a chain of merges, `frequencyHz` is the live owner's
  centre (unless the alias was released at the alias ceiling: then null), and
  null when no live discovery owns the folder. Native `dsd-fme-call` names
  carry no frequency and their `frequencyHz` stays null.
- Never listed: files modified in the last 10 s (still being written),
  `TEMP_` files, live probe folders (`probe-*`), names that match neither the
  dsd-fme call pattern nor the scanner recording id, symbolic links and
  non-regular files. Files that vanish during a scan are skipped.
- Digital call files (since 2026-11-25): a `dsd-fme-call` or `dv-call` file
  is listed, counted and served only while a stored call row
  whose own trust fields prove the call clear links that exact file (the
  transmissions route's rule: an unproven or encrypted call, a file no row
  links, a pruned row and Activity off all leave it out). Its `id`, its `key`
  and the file route then answer 404 `RECORDING_NOT_FOUND`, as an unknown
  recording, and `counts` and `scannedFiles` leave it out. The answer is read
  from the Activity store's link index in memory at
  every listing and download, so a call's file appears once its row is linked:
  a link that comes, goes or changes for an indexed call file raises
  `revision` and sends a `recordings:changed` notice. The same rule holds for a
  link stored with the row, for a file found after the row (a late file) and
  for links an older store gains at open, before and after a restart. Keep and
  delete of such a file answer 404 too; it stays on disk under the usual
  retention. A Keep of a listed call file records that its call was proven
  clear. A current refusal hides the file even when Kept. After pruning,
  only a Keep verified under the current rule stays listed and playable.
  WaveKit rechecks older Keeps when their Activity links load or change.
  If the row is already gone or fails the check, the file stays Kept and
  protected on disk but is hidden and returns 404. Scanner
  probe call files (`scanner-dv`) keep their own rules
  ([scanner probe recordings](engineering/scanner-rules.md#digital-voice-recordings)).
- Catalogue: the list is served from memory, never from a walk of the disk per
  request, and kept in date order as it changes. Other orders rank matches
  one page at a time. The core
  builds the catalogue in the background at start, newest folders first; until
  it is complete a listing waits at most 750 ms and then answers from what is
  indexed with `indexing: true`. Writers keep it current without a rescan: a
  scanner finalize or delete (the discovery's recording count changed),
  retention (the scanner reports the folders it emptied), a deleted discovery
  (its unkept files leave the list at once and the folders are checked again
  10 s later), a merge (owner and frequency are read at list time), a dsd-fme
  call that ended (only that decoder's directory, only newer calls), and Keep,
  unkeep or delete (re-checked at once; the next listing waits for it). A file
  still being written is listed once it is 10 s old. A slow reconcile re-reads
  one folder at a time (20 ms between folders and between chunks of 256 names,
  then 60 s of rest) and catches anything else, such as a file removed by hand.
  `revision` changes with every change to what is listed, to `kept` or to an
  owner. Every indexed file passed the download's checks when it was indexed;
  the download checks again at request time.
- Bounds: at most 50 000 recordings, newest first, enforced as files are
  indexed. Past it only the oldest are left out: `truncated` is true and
  `truncatedBefore` is the newest modification time left out. `truncated` is
  also true past 20 000 recording folders (the folders changed least recently
  are left out) or 100 000 names in one folder. At most 4 KiB read per header
  and 8 filesystem operations in flight. Measured on the Mac with protection
  on and a change (a new recording, a Keep, an owner change) before every
  listing, host load about 85: at 10 000 files a page takes 1.6 ms (p50, 3.4 ms
  p95) and a filtered page 3.6 ms (p50); at 50 000 files a page takes 13 ms
  (p50, 20 ms p95) and a filtered page 25 ms (p50). No filesystem call once
  warm; the first answer comes within 760 ms, marked `indexing`.
- Live notices: the `recordings` WebSocket channel (protected mode only) sends
  `recordings:changed` with `data` holding `revision`, `added`, `removed`,
  `changed` and `indexing`: counts only, never an id, at most one a second.
  Refetch the list and any open frequency summary.

#### GET /api/recordings/:id/file

Whole-file download under the protected download lease (429 `ACCESS_CAPACITY`,
401 `AUTH_REQUIRED`, 503 `ACCESS_UNAVAILABLE` as the scanner download).
`Content-Type: audio/wav`, `Content-Disposition: attachment;
filename="<basename>"`, `Accept-Ranges: none`, `Cache-Control: no-store`. No
`Range` support: a request with `Range` gets the whole file with 200, so a
browser player must buffer the file to seek. The id is a listed `id` or a
recording key: an Activity row's `recording.id` plays as it is (`scan:…` keys
are inventory ids; a `dsd~<call name>` key is served from the first dsd-fme
directory that holds it, for a name the listing would list only). The id is checked against `RECORDING_INVENTORY_ID`
or `RECORDING_DSD_KEY` before any filesystem lookup and resolved again at
request time with the listing's rules; the opened file is verified (regular,
not fresh, the same file the directory names, no symbolic link on the way). An
unknown, malformed or no longer eligible id is 404 `RECORDING_NOT_FOUND`.

Errors: `{ error, code, message }` with `RECORDINGS_QUERY_INVALID` (400),
`RECORDING_NOT_FOUND` (404) or `RECORDINGS_UNAVAILABLE` (503). Error bodies and
log lines name no path, file name, directory or decoder option.

#### PUT and DELETE /api/recordings/:id/keep, DELETE /api/recordings/:id

Keep protects one recording from every WaveKit deletion owner (the dsd-fme call
pruner, scanner evidence retention, discovery removal and analog retention)
until it is unkept. `PUT` keeps, `DELETE` on `/keep` unkeeps; both are
idempotent and answer 200 `{ "id", "kept", "changed" }` (`changed: false` when it
already was so). `DELETE /api/recordings/:id` removes a dsd-fme call recording
or a scanner digital voice recording (`scan:` id, a file under
`recordings/dv/<discovery>/`): 200 `{ "id", "deleted": true }`. A scanner delete
follows the same rules and also updates the scanner's bookkeeping: the id leaves its
observation, the discovery's `evidence.recordings` drops by one (never below zero),
the change is journaled and a `scanner:discovery` `updated` event is sent. The file is
unlinked first; if the bookkeeping then fails the answer is still 200 (a count is
logged) and the dangling id resolves to no file. An analog scanner recording
(`analog-<uuid>.wav`) or a scanner that is not running answers 409
`RECORDING_DELETE_UNSUPPORTED`; a recording whose discovery is being removed 409
`RECORDING_BUSY`; a file the scanner no longer owns, a symbolic link on the way or a
folder swapped during the delete 404 with nothing deleted. Unkeeping is allowed after
the file is gone.

Protected mode only: the routes are mounted with the inventory while
`RECORDING_KEEPS_REQUIRES_ACCESS` is true and the access controller is present
(legacy: 404). They take the same mutation admission as the other protected
operator writes (cookie and CSRF, or the machine credential), checked before the
body is read; a body is ignored and at most 1 KiB (413). `Cache-Control:
no-store`.

Keys are never paths: a dsd-fme call is kept by its call name, a scanner
recording by its recording id. A dsd-fme key covers every same-named call in
every dsd-fme recording directory: Keep protects all of them, unkeep unprotects
all of them, and delete removes only the one the id names. Keep re-opens and verifies
the file through the inventory and protects it before that check, so a pruner
running at the same moment never removes it. Delete renames the verified file
into a private `0700` directory next to it, checks it is still the same file,
then unlinks it; a file that changed answers 404. A recording directory that
other users may write (group or other write without the sticky bit) refuses
delete with 500 `RECORDING_DELETE_FAILED` (logged once per refusal, no path):
another user could rebind the private directory's name. Fix the directory mode,
for example `chmod go-w <dir>` (or `chmod +t <dir>` for a shared directory), then
retry. The delete records its progress by name inside the private directory: the
moved file keeps its own name until its identity check passed, then is renamed
`verified` just before the unlink. A crash leaves a `.wavekit-delete-*` directory
that is never listed; at the next start in protected mode, before any
decoder or the scanner runs, a bounded sweep (at most 64 directories) visits the
dsd-fme recording directories with their `WAV`/`wav` folders and every scanner
`recordings/dv/<discovery>` folder. It acts only on a directory that is provably
WaveKit's (the exact name pattern, a real directory with no symbolic link from the
configured root, owned by the core's user, mode exactly `0700`): a lone `verified`
file is unlinked while the keep store is ready; a lone entry named like a recording
is put back under its name, never replacing a file; an empty directory is removed;
anything else (including older-format `recording` entries) is left and counted. One
info line with counts, never a name or path. Legacy mode does not sweep.

Discovery merges (both modes): the dropped discovery's recording and evidence
folders stay where they are and the survivor adopts them as aliases (persisted). Past
64 aliases per discovery the oldest aliases that no longer have a folder on disk are
released (warned as a count); an alias that still has a recording or evidence folder is
never released, so a survivor keeps every folder it adopted until retention empties it.
At startup, folders an older core released are given back to their survivor (see
`folders` in `GET /api/scanner`). A folder no discovery owns is never deleted by
retention. Alias folders count as the survivor's: its Keep protects
them in retention, their recording ids keep resolving, a kept file in any alias makes
the survivor hold kept recordings (409 on its removal), and removing the survivor
removes the alias folders too, file by file through the keep decision. A capacity
eviction now removes the evicted discovery's folders and aliases like an inactive
prune (a discovery holding kept recordings is still never evicted, and kept files
stay). Merges and evictions made before the 2026-10-17 core keep their orphan folders: those
the startup cannot trace stay on disk untouched.

A recording a discovery lists in another discovery's folder (a co-channel split moved its
observation onto a twin, or a merge made that folder an alias; the file never moves) belongs
to the discovery listing it, for every kind (analog and digital). The ownership is kept apart
from the 256-observation window (persisted and journaled), so it lasts after that
observation ages out: deleting, pruning or evicting the folder's discovery never deletes the
file, it stays playable, and the owner's Keep protects it from retention.

A configured recording root that is itself a symbolic link (a dsd-fme recording
directory such as `data/recordings -> /Volumes/usb/recs`, or the scanner storage
directory) is resolved once, at startup: the pruner, scanner retention, discovery
removal and the inventory then work through its real directory, and a link
re-pointed later has no effect. A symbolic link below that real directory is
still never followed. If the real directory is later replaced (its device and
inode no longer match), deletion from that root stops (fail closed, a count is
logged) until the core restarts. A root that does not exist at startup keeps
the plain-directory rules, so a link created there later is not followed.

The keep store is `<stateDir>/recording-keeps.json` (`RECORDING_KEEPS_FILE_NAME`,
counted in the `operator-data` storage area): written to a temporary file,
synced, renamed and the directory synced. It opens before any decoder in both
access modes, so a keep made in protected mode also protects in legacy mode.
Bounds: 2 000 entries, 512 MiB of kept bytes (the default dsd-fme call cap, each
file counted at its size when kept) and a 1 MiB file; past an entry or byte bound
Keep answers 409 `RECORDING_KEEP_LIMIT`. Kept dsd-fme bytes still count toward the
pruner's size cap. A missing file is an empty store. An unreadable, malformed or
over-bound file is left in place and the store is `failed`: every recording
counts as kept, nothing is pruned or deleted, and Keep, unkeep and delete answer
503 `RECORDING_KEEPS_UNAVAILABLE` until the file is fixed and the core restarts.
While the store loads every answer is "kept" too.

| Code                           | Status | When                                                      |
| ------------------------------ | ------ | --------------------------------------------------------- |
| `RECORDING_NOT_FOUND`          | 404    | Unknown, malformed or no longer eligible id; file changed |
| `RECORDING_KEPT`               | 409    | Delete of a kept recording (unkeep first)                 |
| `RECORDING_BUSY`               | 409    | A Keep and a delete of the same recording overlapped      |
| `RECORDING_KEEP_LIMIT`         | 409    | Keep would pass 2 000 entries or 512 MiB                  |
| `RECORDING_DELETE_UNSUPPORTED` | 409    | Delete of an analog scanner recording, or no scanner      |
| `RECORDING_KEEP_FAILED`        | 500    | Keep or unkeep failed otherwise (fixed text per action)   |
| `RECORDING_DELETE_FAILED`      | 500    | Delete failed otherwise, or a shared writable directory   |
| `RECORDING_KEEPS_UNAVAILABLE`  | 503    | The keep store is loading, failed or cannot be written    |

Bodies are `{ error, code, message }` with fixed text; no path, file name or
submitted value. Statuses are pinned in `RECORDING_ERROR_STATUS`.

```bash
# <id> URL-encoded, as listed by GET /api/recordings
curl -X PUT --header "@$HOME/.config/wavekit/machine-token.header" \
  http://localhost:9000/api/recordings/<id>/keep
```

## Activity

[Search](#get-apiactivity) · [Event detail](#get-apiactivityeventid) ·
[Facets](#post-apiactivityfacets) · [Trails](#get-apiactivitytrails) ·
[Band map](#get-apiactivitybandmap) · [Timeline](#get-apiactivitytimeline) ·
[Recording links](#recording-links) · [Status](#get-apiactivitystatus) ·
[Cursor errors](#query-and-cursor-errors) · [WebSocket replay](#websocket)

Persistent decoder-event search. On by default with bounded retention and
admission (see [Configuration](#configuration)). Turn it off with
`activity: { enabled: false }` or `WAVEKIT_ACTIVITY__ENABLED=false`. The
database is `<stateDir>/activity/activity.db` (`stateDir` defaults to `data`,
`WAVEKIT_STATE_DIR`; the compose profiles mount it on a volume). Disabled mode
creates no `activity` directory. The routes stay registered and answer 404
`ACTIVITY_DISABLED`. The other WebSocket channels are unchanged.

Opening the store needs Node 24 and `node:sqlite` with FTS5
(`contentless_delete`). A failed probe creates no files. A lock or a
schema mismatch means a database is already there. The lock is
`<stateDir>/activity/activity.lock.db`, held by the writer worker with
`PRAGMA locking_mode=EXCLUSIVE` until close or process death. A second
opener gets `ACTIVITY_STORE_LOCKED`. WaveKit keeps running either way.
The activity routes then answer 503:

```json
{
	"error": "ServiceUnavailable",
	"code": "ACTIVITY_UNAVAILABLE",
	"reason": "ACTIVITY_STORE_LOCKED",
	"message": "activity store is locked"
}
```

`reason` is `ACTIVITY_UNAVAILABLE` (runtime, FTS5 or an invalid limit),
`ACTIVITY_STORE_LOCKED`, `ACTIVITY_SCHEMA_MISMATCH`, or `ACTIVITY_OPEN_TIMEOUT`
(the writer did not open within 5 s). When error
disclosure is off (protected mode), `message` is `Request failed` and
`reason` is still set. The response does not include the open error text.

From the 2026-10-30 core the store opens in the background while the rest of
WaveKit starts, and a failed open is retried: after 5 s, 15 s and 60 s, then
every 5 minutes. A missing `node:sqlite` or FTS5 and a schema mismatch are not
retried. Until the store is open the activity routes answer 503
`ACTIVITY_UNAVAILABLE` with `error` `ActivityQueryError`, the last failure's
code in `reason` (absent while the first open runs) and the fixed message
`Activity store is not open`; `GET /api/activity/status` answers 200 and says
which state the store is in (see [GET /api/activity/status](#get-apiactivitystatus)).

The store holds three kinds:

- `decoder-reception`: decoder output envelopes. Output types `sync`,
  `rates`, `stats`, `status` and `error` are counted as excluded telemetry and
  are not stored. Provenance names the source and channel frequency
  when WaveKit knows them; see [Provenance](#provenance).
- `analog-transmission`: one record per closed
  [`live-audio:transmission`](#live-audiotransmission) of the live
  demodulator (since 2026-10-17: merged, at least 500 ms of audio, carrier evidence on nfm/wfm; see
  activity hygiene there). `eventId` is the `transmissionId`, `producedAt` is `endedAt`,
  and `payload` is `AnalogTransmissionPayload` (the closed event without
  `state`). The summary has `category: "voice"`, `protocol: "analog"`, the
  source id, `frequencyHz` from the event-time frequency (null when unknown),
  `decoderId: null`, a title such as `NFM 446.00625 MHz` (or
  `NFM transmission` without a frequency) and fields `durationMs` (ms),
  `modulation` and `peakChannelPowerDbfs` (dBFS, when known), plus `ctcssHz`
  (label `CTCSS`, Hz), `dtmf` (label `DTMF`) and `dcs` (label `DCS`, such as
  `023N`; since 2026-10-16) when the closed event's `tone` has them; those values are also
  searchable text, and a DCS code is indexed under both spellings
  (`DCS 023N` and its twin `DCS 047I`), so a search for either finds the row.
  Older rows have no `tone` (or no `tone.dcs`). A `noise`-mode row carries
  `squelchMode: "noise"` and `noiseQuietingDb`. A close is stored one second after
  the final close is published (about 2.5 s after the audio ends for an ordinary
  squelch close, which first waits the 1.5 s merge gap), and not at all when an accepted paging or APRS reception matches it (pager data is
  not voice; see [detection rules](engineering/scanner-rules.md#detection-quality-admission-association-and-data-bursts)).
  Search with `kinds=analog-transmission`, by source or frequency. Admission is
  non-blocking and counted like decoder receptions, with one per-decoder
  token bucket per source (`analog:<sourceId>`).
- `ingestion-gap`: written when rows are dropped.

Entity coalescing: repeated receptions of one tracked entity are merged into
one row per 60 s instead of a row each. In short, periodic sensor and position
readings are kept at about one row per entity per minute, plus a row for every
identity change and every event (a doorbell, a button, an AIS static report,
an APRS message). Tracked entities, per decoder: an
`aircraft` (per ICAO address), a `ship` (per MMSI, AIS types 1, 2, 3, 18, 19
and 27 only), an APRS position and a Meshtastic position (below), and an
rtl_433 sensor reading (`signal` output, per `model`, `id` and `channel`).
Every other output (pages, calls, ACARS, VDL2, ...) stays one row per message.

Every reception of a tracked entity updates the entity's latest state: the
union of its allowlisted fields, the newest value of each winning. A reception
is stored as a row when it is:

- a first sighting (or the first after the entity was evicted);
- informative: any field off the allowlist, or outside the type's gate (every
  other AIS type, APRS objects, messages and weather, other mesh ports, a
  sensor reading with a button, event or other unknown field, or one with no
  measurement at all: only `model`, `id`, `channel`, metadata or battery
  state, as doorbells and remotes send); it is stored with its own fields;
- an identity change: a first or changed aircraft `callsign`, `squawk` (so an
  emergency squawk), `onGround`, `category` or `emergency`; ship `navStatus`,
  `name`, `callsign`, `imo`, `shipType`, `destination`, `eta` or `draught`;
  APRS `symbol` or `comment`; sensor `battery_ok` or `subtype`;
- due: 60 s or more after the entity's last stored row.

Anything else is held: merged into the latest state, counted in
`stats.coalescedPositions`, never rate-limited (not a loss, no ingestion gap).
The entity's next stored row carries the merged latest state as its
`decodedData` and presentation (for example a velocity message's row also
shows the callsign, squawk, altitude and position heard before it) and
`coalesced: { receptions, firstSeenAt, lastSeenAt }` for the receptions it
stands for (`receptions - 1` were not stored on their own). Held receptions
that no row follows (the aircraft went out of range) are stored as one row 60 s
after the first of them, so the stored state is never more than 60 s behind;
held receptions of an evicted entity, and all of them at shutdown, are stored
at once. Such a flushed row is a snapshot of the entity's latest state taken
when Activity stores it: its `producedAt` and `receivedAt` are that store time
(never earlier than its latest held reception), so rows in list order (`seq`)
also read in time order, and its `coalesced` (present even for one held
reception, `receptions` then 1) says when the receptions it stands for were
heard: `lastSeenAt` is the latest of them, up to 60 s before the row's own
time. Before the 2026-11-01 core a flushed row kept its latest reception's
times, so it could list up to 60 s out of time order. If a flushed row's write
fails, its receptions are held again and retried (no `write-failed` drop); a
failed reception row hands the held receptions it carried to the entity's
next row. Once the store is closing nothing can retry them, so a row whose write
fails then counts as one `write-failed` drop (in the shutdown ingestion gap).
These held rows skip the per-decoder admission bucket (at most one per
entity per 60 s) but take a global token; one the global bucket, the queue caps
or a paused store turn away stays held and is retried after `pauseRetryMs`
(`stats.coalesceDeferrals`, not a loss). A held row whose write failed, an
evicted entity's included, waits one window (60 s) before its next try, so a
writer that keeps failing sees at most one try per held row per minute. An
evicted entity's held row still waiting when the entity is stored again (its
newer first sighting was queued first) is dropped and counted in
`stats.coalesceSuperseded`: its state is older than that row, and stored after
it, it would list as the entity's latest. Only at shutdown, or past 4,096
evicted entities waiting for queue room, is a held row dropped (counted as
`queue-full`). A gap of more than 60 s between two receptions drops the old
position and kinematics from the latest state (identity is kept).

Merged state is bounded: an allowlisted value over 1 KiB of JSON is never
merged or remembered, and the reception carrying it is stored as its own row.
If a row's own data and the merged state still exceed one envelope (128 KiB),
the row is stored as its own data, the held receptions stay held for their own
row, and `stats.coalesceMergeFailures` counts it.

Allowlists: aircraft position, altitudes, speed, track, headings, vertical
rate, signal, message counts, timestamps and readsb's reception metadata
(`readsbFormat`, `sbsSourceTimestamp`, `sbsContentId`, `jsonSourceTimestamp`,
`modeS`; a Beast frame whose address is not CRC-proven is never tracked);
ship position, `cog`, `sog`, `heading`, `channel` and timestamps; sensor
weather measurements (`temperature_C`/`_F`, `humidity`, pressure, wind, rain,
UV, light, moisture, battery voltage) and rtl_433's time, level and protocol
metadata. Before the 2026-10-31 core the readsb metadata and the AIS `channel`
were missing from these lists, so every ADS-B and AIS reception was stored
and the admission buckets dropped most of them as `rate-limited`.

At most 4,096 entities are tracked (about 3,000 at the busiest sites: 600
aircraft, 2,000 vessels, some hundreds of APRS stations and sensors); about
2.8 KB each at most (1.3 KB tracked, 1.5 KB while a reception is held), so
about 11.5 MB. Past the bound the least recently stored entity is evicted and
its held receptions are stored. A reception whose write fails is not counted
as stored, so its retransmission is. The live trackers,
`aircraft:*`/`vessel:*` and `decoder:output` WebSocket messages still carry
every update.

Effective retention is whichever cap binds first. Which rows a cap removes
depends on the retention policy (see [Retention](#retention)); under
`oldest-first` a busy position feed shortens retention for rare events too. With
coalescing, N entities in continuous view add about N × 1,440 rows a day: 100
aircraft and vessels fill 250,000 rows in about 1.7 days, 300 in about 14
hours, while the 3-day age cap binds below about 58 entities. 60 aircraft at 2
SBS messages/s each (120 receptions/s) store about 4,300 rows an hour (60 × 60
due rows, plus each aircraft's first sighting, onGround and squawk) with no
`rate-limited` drops; before the 2026-10-31 core the same load stored about
73,000 rows an hour and dropped about 360,000 receptions an hour as
`rate-limited`. Without coalescing (1 Hz per entity) the admission limits
(50/s global) would fill the row cap in about 83 minutes. The 256 MiB byte cap can bind earlier when rows are large.

Receipts, recordings and transcripts are not written.

APRS and Meshtastic positions are tracked the same way: an `aprs`
output per source callsign and decoder when its `dataType` is `Position`,
`Position with messaging`, `Position with timestamp`, `Position with timestamp
and messaging`, `Mic-E` or `Mic-E (old)`, it has a finite `lat` and `lon`,
and every other field is on the position allowlist (`source`, `destination`,
`path`, `dataType`, `lat`, `lon`, `altitude`, `course`, `speed`, `raw`,
`timestamp`) or an unchanged `symbol` or `comment`; a `meshtastic` output per
`from` node and decoder only for port 3 (POSITION) with radio and packet
metadata alone. Every other APRS data type (objects, items, messages, status,
weather, telemetry), any packet with weather or a message, and every other
Meshtastic port are always stored as their own rows.

Meshtastic flood copies: a `meshtastic` reception with the same `from`,
`id` and `portnum` and the same payload hash (32-bit FNV-1a over `portnum` and
`payloadB64`; two different payloads collide with probability about 2^-32, so a
distinct packet is dropped that rarely) as a reception queued at most 30 s
earlier (by `receivedAt`, inclusive) is dropped as `flood-copy`, on every port.
The check runs after the closed and telemetry checks and before coalescing and
rate limiting, so a copy takes no admission token and touches no coalescing
state; copies are not losses and open no ingestion gap. Only queued receptions
are remembered: a failed or skipped write forgets its entry (a timed-out write
keeps it), so a later copy can still be stored. `id` 0 or missing, `from`
missing, a non-integer value, a different payload, a backward clock step or more
than 30 s apart means "not a copy". A copy dropped while its original was still
queued is not re-admitted if that write later fails. The memory holds at most
20,000 live entries (oldest evicted), about 4.4 MB and at most about 5.6 MB.
The live mesh tracker and `decoder:output` still see every copy.

### Provenance

From the 2026-10-16 core a decoder reception's `provenance` carries `sourceId` and
`frequency: { hz, basis: "channel", tuningTrust }` when WaveKit can resolve them;
otherwise both stay null, as before. Provenance comes only from the decoder's
binding (its configured `sourceId`, or the default source; and its configured
target frequencies: `frequencies`, `options.frequencies` or `options.frequency`)
and from a frequency the decoder itself reports in its payload. It is never
inferred from decoded content or from a protocol constant. A decoder that reads
its own device (external input, for example readsb with `rtlTcpHost`) has
`sourceId: null`. `hz` is rounded to an integer in (0, 10^12]; anything else
means no frequency. On IQ recordings and SDR++ inputs without a tuner snapshot,
a raw audio decoder keeps the declared capture centre plus its offset as the
target frequency. Its tuning trust remains `unverified`.

`tuningTrust` (superseding the 2026-10-16 core's "unverified for every decoder") is
the tuning ledger's label of the source's live edge (since 2026-11-12): `commanded`
(WaveKit wrote the frames) or `relay` (a relay client's frames through the core's
RTL-TCP relay) when the ledger proves the decoder hears its targets, and
`unverified` otherwise. All of these must hold:

- the decoder reads a WaveKit tuner source (not its own device) and has at least
  one target frequency;
- the ledger proves the centre and the sample rate on the live connection: the last
  frequency and rate frames flushed on it are past the settle with no doubt since
  (a fresh start, a reconnect, a value only declared by the configuration
  baseline: `unverified` until WaveKit or a relay client sends both again), and the
  proven centre is the tuner state's;
- direct sampling is `off` (in direct sampling the receiver does not use the
  tuner centre; a relay value above 2 is the Q branch, as in librtlsdr);
- the proven centre still equals the centre captured when the decoder was last
  created or started (a retune makes it `unverified` until the decoder starts
  again, even when the decoder already follows the new centre);
- every target lies within 0.45 × the proven sample rate of that centre (the usable
  90 % of the IQ bandwidth; ±1.08 MHz at 2.4 Msps).

The input rate is reported only while the ledger proves it. A client that tunes the
dongle host directly, bypassing WaveKit and the relay, is invisible to the ledger
until a detector raises a doubt, so trust can claim a centre the dongle no longer
has. Rows stored before the 2026-10-16 core keep `unverified`.

| Output                                                   | `frequency.hz`                                                                        |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `acars` (acarsdec)                                       | payload `frequency` (Hz)                                                              |
| `vdl2` (dumpvdl2)                                        | payload `frequency` (Hz) when above 0, else the single target                         |
| `meshtastic` (lora-meshtastic)                           | payload `frequency` (Hz)                                                              |
| `ship` (AIS)                                             | payload `channel` A → 161,975,000, B → 162,025,000 if present, else the single target |
| others (readsb, direwolf, multimon-ng, dsd-fme, rtl_433) | the binding's target when it has exactly one, else null                               |

A payload frequency that is missing or invalid falls back to the binding's single
target. From the 2026-10-16 core the AIS adapter emits `channel` on `ship` output, so a
dual-channel AIS decoder (two targets) stores 161,975,000 or 162,025,000 Hz; a
ship message whose channel is unknown still gets `frequency: null` there. multimon-ng's string `frequency` is
not used (its unit is not verified). A lookup or provenance that fails never
loses the reception: it is stored with null provenance. Provenance does not
change `decodedData`, the presentation, coalescing or admission. Search by
`sourceIds`, `frequencyMin` and `frequencyMax` now matches decoder receptions
that carry provenance; rows stored before the 2026-10-16 core keep null provenance.

### Presentation

Decoder receptions stored from the 2026-10-13 core on carry a presentation beside the
unchanged `decodedData`: `protocol`, `category`, `entityKey`, `title`,
`fields` and `position`. It is derived only from the output's own validated
payload, never from RF context, and never converts units (except `altM`,
below). `position` is `lat`/`lon` and is omitted for `(0, 0)`. From the 2026-10-16 core it may
also carry `altM`, whole metres in −500..50,000 (anything else is omitted):
ADS-B barometric altitude converted from feet (omitted for `ground`, whose
elevation is unknown, and for an undecodable altitude), APRS `altitude` in feet,
AIS type 9 `altitudeM` and Meshtastic `altitudeM`. Meshtastic POSITION (port 3)
receptions now carry a position decoded from their payload (canonical base64 of
at most 344 characters, 256 bytes). `entityKey` is null when the
identifier is missing, malformed, or contains a control character
(U+0000–U+001F or U+007F–U+009F). Keys are at most 128 bytes and match
`^[a-z][a-z0-9-]*:[^:]+$`. A row has at most 6 fields and a title of at most
80 characters; long text is cut on a UTF-8 boundary with a trailing `…`. A
position-only row (an APRS or Meshtastic position with nothing else) has a
title, key, position, category and protocol but no fields. Aircraft and ship
rows always list their fields (altitude, speed, track, course, ...): each stored
row stands for the entity's merged state. Before the 2026-11-01 core, rows of
aircraft without a callsign yet, Mode S-only aircraft and class B vessels
could list none. A presentation that fails never loses the
reception: the row is stored without it. Rows stored before the 2026-10-13 core keep category
`other` and no entity key; nothing is backfilled, and old and new rows parse.

| Output                                    | entityKey                                                      |
| ----------------------------------------- | -------------------------------------------------------------- |
| aircraft (`icao` or `hex`, 6 hex, no `~`) | `icao:<UPPER 6 hex>`                                           |
| ship (`mmsi`, 1–9 digits)                 | `mmsi:<9 digits, zero-padded>`                                 |
| APRS station                              | `callsign:<UPPER CALL[-SSID]>` (`-0` omitted)                  |
| APRS object / item                        | `aprs-object:<name>` / `aprs-item:<name>`                      |
| Meshtastic (`from` in `0..0xffffffff`)    | `node:!<8 lowercase hex>`                                      |
| POCSAG / FLEX                             | `capcode:<decimal, no leading zeros>`                          |
| AFSK1200 with a callsign `from`           | `callsign:<UPPER>`                                             |
| DMR / P25 / NXDN call (`talkgroup >= 0`)  | `talkgroup:<tg>`                                               |
| D-STAR / YSF call (no talkgroup)          | `callsign:<MY / source callsign>`                              |
| ACARS                                     | `reg:<UPPER tail, dots removed>`                               |
| VDL2                                      | `icao:<UPPER 6 hex>` when `icao` is valid, else the ACARS tail |
| rtl_433 (`model` string)                  | `sensor:<model>-<id>[-<channel>]` (spaces become `_`)          |

The keys match the live trackers: `icao:` aircraft, `mmsi:` vessels, the APRS
`key` and the Meshtastic node `key`.

Presentation is computed only for receptions the store keeps: coalesced and
rate-limited receptions cost what they did before the 2026-10-13 core, and the internal
`presentationFailures` counter counts kept receptions only.

Row growth and retention: built-row growth from presentation is at most 240
bytes for a position-only row (160 bytes before the 2026-10-16 core; raised so a typical fix
keeps a five-digit `altM` and a mesh `!abcdef12 Position` title, 226 bytes at
seven decimals, without rounding) and at most 1,100 bytes for any row. From the
2026-11-01 core only APRS and Meshtastic rows can be position-only: aircraft and
ship rows always list their fields, so every one of them, a bare fix included,
has the 1,100-byte bound, and an aircraft row's `aircraft` identity may add up
to 320 bytes more (see `aircraft` under the search response). The raise
costs at most 80 bytes per coalesced row, so at most 250,000 × 80 = 20 MB (about
7.5 % of 256 MiB) at the row cap; rows a day are unchanged. When a row does not
fit, its title is clipped and its coordinates rounded to six, five, then four
decimals with `altM` kept; only when nothing fits at four or more decimals is the
same tried without `altM`, before rounding further. Measured
built-row bytes (summary + record + FTS), plain to presented:

| Reception                                         | Plain | Presented | Growth        |
| ------------------------------------------------- | ----- | --------- | ------------- |
| Position-only ADS-B                               | 885   | 1,001     | +116 (+13.1%) |
| SBS `MSG,3` with `onGround: false`                | 910   | 1,183     | +273 (+30.0%) |
| readsb JSON with callsign and squawk              | 1,110 | 1,961     | +851 (+76.7%) |
| APRS position with symbol, comment, course, speed | 949   | 1,723     | +774 (+81.6%) |
| Bare APRS position                                | 882   | 1,017     | +135 (+15.3%) |

On a measured 5,000-row mix (70% position-only ADS-B, 10% full ADS-B, 10% AIS,
5% APRS, 5% pages) the built row went from 890 to 1,179 bytes and the on-disk
size from 1,228 to 1,777 bytes a row (+44.7%). At the 256 MiB cap that mix holds
about 151,100 rows instead of about 218,600 (about 31% fewer), so the byte cap
binds before the 250,000-row cap. A feed that stores mostly bare positions is
closer to +13–15%; SBS and readsb feeds with identity fields, and APRS with
comments, grow more.

### Retention

From the 2026-10-16 core, `activity.retention.policy` decides which rows the row and byte caps
remove. It is `fair-share` (the default) or `oldest-first` (the pre-2026-10-16
behaviour). Age pruning (`maxAgeMs`) is the same under both: it removes the
oldest rows of every feed. The caps, the start-above-cap trigger, the run down to
95% of the cap, the batch size per transaction and the time bound per write are
unchanged and shared by both policies.

Under `fair-share` the rows are grouped into shares. A row with a decoder belongs
to `decoder:<decoderId>`; a row without one (analog transmissions, ingestion
gaps) belongs to `kind:<kind>`. Cap pressure is spread by water-filling: with
share usage `u_i` (rows for the row cap, summed record bytes for the byte cap) and
the 95% target `T`, the level `L` is the largest value with
`sum(min(u_i, L)) <= T`. Only shares above `L` lose rows, never below `L`, and
inside a share the oldest rows (lowest `seq`) go first. A share at or under `L`
keeps its rows until age pruning removes them.

Two exceptions keep the caps binding:

- Indivisible row: pruning frees record bytes faster than live database pages, so
  the last byte excess can be smaller than any row a share above `L` could give up
  without crossing `L`. Then one step deletes the single oldest row of the share
  above `L` with the largest excess (ties by key, ascending). It never touches a
  share at or under `L`.
- Prefix fallback: if a cap is still active after the counters are rebuilt and no
  share is above `L`, one step deletes the oldest rows of all shares alike.

Both count in `retention.prefixFallbackSteps`. The per-share counters are built
by one scan when the store opens (measured 330 ms for 250,000 rows on the
development Mac) and updated after each commit and prune. If that scan fails, the
session runs `oldest-first` until the store is reopened and status reports
`effective: "oldest-first"`. With a single share, `fair-share` deletes exactly
the rows `oldest-first` deletes.

Because `fair-share` can delete rows that are not the oldest, it opens holes in
the `seq` order. Paging and replay detect them; see
[Retention holes](#retention-holes). `oldest-first` opens no holes.

A busy station (estimates, not measurements), with the byte cap binding at about
151,000 rows on the measured row mix (see Presentation): pages about 2,000 rows a day, a
100-node mesh about 14,400, busy APRS about 72,000 and 300 aircraft about 432,000.
Over the 3-day demands (pages 6,000, mesh 43,200, APRS 216,000, ADS-B 1,296,000),
`6,000 + 43,200 + 2L = 151,000` gives `L` of about 50,900 rows. So under
`fair-share` pages and mesh keep 3 days (the age cap), APRS about 17 hours and
ADS-B about 2.8 hours. Under `oldest-first`, 151,000 rows at about 520,000 a day
keep about 7 hours of every feed. A station with one feed keeps exactly the same
rows under both policies. Measured against `oldest-first` on a 250,000-row
fixture, `fair-share` deleted 1.20 times as many rows a second, the file was 3%
larger after 10 cap cycles, and 0.966 times as many rows fit under a 64 MiB byte
cap.

### Configuration

Commented in `config/default.yaml`. A config without an `activity` block, and
every omitted retention or admission field, gets the bounded defaults: 250,000
rows, 256 MiB, 3 days, 50 events/s with a burst of 500 globally, and 20/s with
a burst of 200 per decoder. They are an operator judgement for a Pi-class SD
card, not a measurement. The 256 MiB cap counts live database pages (freelist
pages excluded) and triggers pruning; the WAL pauses writes past 64 MiB. So
256 MiB + 64 MiB is a nominal live-page plus WAL threshold, not a hard disk
ceiling: freed pages return through incremental vacuum, and pruning per write
is bounded. Upgrade: a store that grew under the previous defaults (1,000,000
rows, 2 GiB, 7 days) is pruned down to the new caps a bounded batch at a time
and stays larger on disk until freed pages are vacuumed; set the old values
explicitly to keep them. `maxRows` is an
integer of at least 1,000. `maxDbBytes` is an integer of at least 16 MiB.
`globalPerSecond` and `perDecoderPerSecond` are
positive integers. Commits are batched (about 25 ms). Age pruning runs only
when the oldest row is past the age cap by a slack of `max(60 s, 1% of
maxAge)`, then deletes down to the cap. Row and byte pruning delete down to
95% of the cap and never remove more than the surplus above that mark.

```yaml
activity:
  enabled: true
  retention:
    maxRows: 250000
    maxDbBytes: 268435456
    maxAgeMs: 259200000
    policy: fair-share
  admission:
    globalPerSecond: 50
    globalBurst: 500
    perDecoderPerSecond: 20
    perDecoderBurst: 200
```

Environment overrides, in addition to `WAVEKIT_ACTIVITY__ENABLED`
(`false` turns Activity off):

- `WAVEKIT_ACTIVITY__RETENTION__MAX_ROWS`
- `WAVEKIT_ACTIVITY__RETENTION__MAX_DB_BYTES`
- `WAVEKIT_ACTIVITY__RETENTION__MAX_AGE_MS`
- `WAVEKIT_ACTIVITY__RETENTION__POLICY` (`fair-share` or `oldest-first`)
- `WAVEKIT_ACTIVITY__ADMISSION__GLOBAL_PER_SECOND`
- `WAVEKIT_ACTIVITY__ADMISSION__GLOBAL_BURST`
- `WAVEKIT_ACTIVITY__ADMISSION__PER_DECODER_PER_SECOND`
- `WAVEKIT_ACTIVITY__ADMISSION__PER_DECODER_BURST`

### GET /api/activity

Search summaries inside one snapshot.

Query parameters: `kinds`, `sourceIds`, `decoderIds`, `protocols`,
`categories`, `frequencyMin`, `frequencyMax`, `producedFrom`, `producedTo`,
`entityKey`, `text`, `refs` (`type:value`, repeated), `hasRecording` (`true`
or `false`), `channelHz`, `nearHz`, `toleranceHz` (see "Channels" below),
`order` (`asc` or `desc`), `limit`, `pageToken`. An unknown
parameter is 400
`ACTIVITY_QUERY_INVALID`; its message names the rejected parameter and lists
all accepted parameters, derived from the same list that validates the query.

`text` is plain text. The server tokenises it and quotes each token; it is
not a raw FTS5 query. Indexed text is the title, the protocol, field labels,
string, numeric and boolean field values, and string leaves of the decoded
JSON. Whitespace- or punctuation-only text applies no text filter. The
search is a bounded projection
(`searchCoverage: "bounded-projection"`), not a search of every raw byte.
Activity reads (search, detail, facets, trails, band map and timeline) share
one reader. One read runs at a time and up to 8 more wait in a shared queue.
A caller may hold up to 4 reads, running plus waiting, so a page that opens
the list, facets and messages at once is queued, not refused. A caller's
reads start in the order they arrived, and waiting callers take one turn
each in rotation, so one caller's burst delays another caller by at most one
read per turn. A caller's first waiting read has at most 8 reads ahead of
it; a later one is passed by at most 32 other reads (4 x 8), even while new
callers keep arriving. Each read ends within its deadline (250 ms for
search, detail and facets, 1 s for trails, band map and timeline), so that
is about 2 s or 8 s behind searches and up to 8 s or 32 s behind the
slower reads. Starting or restarting the reader (up to 5 s) happens before
the deadline begins and comes on top. The caller is the admitted access
principal (a session's device id, or the machine principal), or else the
request IP. Without an access controller, admission keys on `request.ip`. A
reverse proxy without `trustProxy` shares that one key, so every client shares
one caller's 4 slots. `x-activity-client` is ignored.

A fifth read from one caller, or any read while the queue is full, gets 429
`ACTIVITY_QUERY_BUSY` with `Retry-After: 1`. Retry after that many seconds.
`Retry-After` is readable by cross-origin browsers in both access modes
(`Access-Control-Expose-Headers: Retry-After`).

**Response** (200): `items` (summaries), `nextPageToken`, `replayCursor`,
`snapshot` (`lowBarrier`, `highWater`, `expiresAt`), `searchCoverage`.
A summary of a merged entity row also has `coalesced: { receptions,
firstSeenAt, lastSeenAt }` (see entity coalescing above), as does the record
from `GET /api/activity/:eventId` and the `activity` WebSocket replay frames.
An aircraft row stored from the 2026-11-01 core also has `aircraft`: who the
aircraft was when the row was stored, `{ callsign?, registration?, typeCode?,
typeDescription?, operator? }` (each at most 64 bytes, absent when unknown, the
whole member absent when nothing was known). The row's presentation is fitted to
the 1,100-byte growth bound first; the identity gets what it leaves plus an
allowance of 320 bytes (5 members × 64 bytes) that only the identity can use.
Both are built-row bytes (summary + record + FTS), not raw value bytes: each
value is stored JSON-escaped in the summary and the record (a `"` or `\`
counts twice) and raw in the FTS text, plus 94 bytes of member name, keys,
quotes and punctuation per JSON copy. An ordinary identity (`WKA52`, `N0WK52`,
`B77W`, `Boeing 777-300ER`, `WaveKit International Airways`) costs 373 bytes
and stays whole on a row listing all its fields (881 bytes of presentation,
1,254 in all). Only past the allowance are members left out, from the lowest
priority (`typeDescription`, `operator`, `typeCode`, `registration`, then
`callsign`): an identity of five 64-byte values costs 1,153 bytes (1,793 when
every character is escaped). The callsign
comes from the entity's merged state, the rest from the aircraft enrichment
cache already in memory (never a lookup at store time); when the cache no
longer knows the aircraft (a fading aircraft's final row, stored up to 60 s
after its last reception), the row carries the identity the entity's earlier
rows stored. `operator` is the callsign's airline when known, else the
registered operator. Search matches these values, so an
aircraft's history is found by registration after it has left the live fleet.
Default page size is 100 and the maximum is 200. A page token is bound to
the same query and expires with the snapshot (5 minutes).

#### Recording links

A row with a playable recording has `recording: { id, durationMs }` in its
summary (search, replay frames). `id` is the recording's stable key, the same
string as the recordings catalogue item's `key`; `GET
/api/recordings/<id>/file` plays it (protected mode). `durationMs` is the
saved audio length for app recordings, the call duration for native calls, or null when unknown. One id joins
both directions:

- row → recording: `recording.id`;
- recording → rows: `GET /api/activity?refs=recordingId:<key>` (read from the
  refs index, a few ms at 250,000 rows), or the catalogue item's
  `activityEventId`;
- In search and replay, `hasRecording=true` keeps rows whose summary shows a
  recording after privacy checks. `false` includes rows whose link was withheld
  and rows with no link. "With audio" uses this filter.

A filtered page can be short or empty. Follow `nextPageToken` while present.
For `hasRecording`, facets and `channelMatch` still count stored references.
An explicit `refs=recordingId:<key>` filter excludes refused call links from
search, replay, facets and `channelMatch`. Activity does not check the file. A fresh
or still-loading recording can return 404, as can a deleted file until the
link sweep runs.

Which rows link:

| Recording                                           | Activity row                                                                                                                                                                             |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WaveKit digital call recording | its `call_end` row, matched by decoder, call id, protocol, slot and start instant |
| scanner analog recording                            | one `recording-change` row, written when the scanner keeps the file for good (after any provisional hold). A file discarded at its finish or when its hold ends never gets a row         |
| native scanner probe WAV                            | no link to a parked native file                                                                                                                      |

A `dv-call` recording requires final clearance and a matching call binding.
WaveKit checks the binding when reading the row and verifies the audio
when opening the file by either key or inventory id. DMR, P25 phase 1,
NXDN, YSF and D-STAR can qualify. See [Call recordings](DIGITAL-VOICE.md#call-recordings).
Already linked native YSF and D-STAR files retain their existing replay
rules. New native files do not acquire a link by matching a name and time.
Native DMR and unknown files remain hidden. Refused links do not match a
recording key search and their rows still match `hasRecording=false`.

WaveKit lists and serves eligible `dv-call` recordings from scanner probes.
Native probe files are separate. A probe that parks a native file in its discovery's `dv`
folder leaves it under scanner retention. A parked file, including one
moved there by an older core, is
not in `GET /api/recordings`, answers 404 from
`GET /api/scanner/recordings/:recordingId` and is not among an observation's
`recordingIds` (see [scanner probe recordings](engineering/scanner-rules.md#digital-voice-recordings)). Older unbound `dv-call` files remain hidden.

A link goes when its file goes (pruned, deleted, retention, a removed
discovery, removed by hand): once a complete catalogue has lacked the key on
two sweeps at least 90 s apart (sweeps every 60 s), the row loses `recording`
and its `recordingId` ref; the row itself stays. A sweep leaves a key as it is
while the catalogue cannot tell about it: its first build, a full pass or
refresh re-indexing folders, a pass that met a directory error, files left out
at a bound, and, for a `dsd~` key only, a configured dsd-fme directory that is
missing (not created yet, or unmounted); other keys are still judged. So a
deleted file's link usually goes within two to three minutes. Only the summary and the refs change: the stored record stays as it
was received. For older native links, Activity stores and serves only the
file name (`decodedData.wavFile`), never a path, and drops a
`wavFile` that is not a call file name. It stores the name only for a call its
`call_end` proves clear and whose file the recordings route may serve: an
unproven or encrypted call
stores no file name. Rows stored by cores before links are
linked once, in the background, after the store opens (rows of a probe whose
file is not in the catalogue are unlinked by the sweep), and their `wavFile` is
served as a file name under the same rule (see `GET /api/activity/:eventId`).

A `recording-change` record's `payload`: `change` (`"finalized"`),
`recordingId` (the key, `scan:<discoveryId>~<file>`), `recordingKind`
(`"scanner-analog"`), `discoveryId` (the folder's discovery), `observationId`,
`sourceId`, `frequencyHz` (the recorded centre, as measured or demodulated;
null when unknown), `observationStartedAt` (the observation's start: a long
transmission rolls over into several files, so a later file starts after it),
`durationMs` (audio length), `finalizedAt` (when kept), since 2027-01-01 `noClearVoice`
(as in the recording's `facts`, absent once a decoder named what the file holds; when it is true the
event's summary has a `noClearVoice` field) and, since 2026-11-16,
`channel` (`{ discoveryId, frequencyHz }`: the discovery owning the file when
it was kept, through merges, and that discovery's frequency). The protocol
stays `analog`. Confirmed POCSAG and FLEX recordings use category `paging`,
APRS uses `aprs`, and the three `Data` titles use `other`. Speech, unknown,
recordings without content and rows stored by an older core stay `voice`. Its refs
include `recordingId`, `discoveryId` and `observationId`. With `channel` the
summary uses the channel frequency. The measured centre stays in the record.

Use the summary `title` for the recording name. New rows carry `content` in
both the payload and summary `fields`. The table lists the evidence available
when the scanner kept the file. The audio measurements are estimates.

| `content` | Title | Evidence |
| --- | --- | --- |
| `pocsag`, `flex`, `aprs` | POCSAG, FLEX, APRS | Confirmed decode for this observation |
| `decoded-data` | Data | Other confirmed data or multiple data protocols |
| `pager-burst` | Digital signal | Preamble followed by a data spectrum |
| `data-burst` | Digital signal | A sustained symbol clock in the audio, or loud, flat bursts with little pitch and a quiet interval |
| `speech` | FM voice | Pitch and level variation in the file |
| `unknown` | FM transmission | Insufficient or conflicting evidence |

Speech anywhere in the part rules out a data or protocol title. A page and
a spoken reply in one file get `FM transmission`. A decode must fall within
that part's detected span. Live decoder timestamps can reflect processing
delay, so a message parsed after the signal ends can miss the title.
A late decode dated inside the same observation and part can change
`unknown` to a confirmed data name when the recorder found no possible
speech. For replay, the entire gap-free IQ capture must also fit within
the observation and this part's detected span. Pre-roll before the signal
rules out a replay title. Search, detail and the recordings catalogue then use the new name
on the same event and file. The category changes with the name. Reload
a previously fetched row to see the correction.

Older summaries without `content` can say `FM voice` or `Recording <MHz> MHz`
without a speech measurement. Clients can display `FM transmission` for those.
After a rollback the previous core's strict stored-record validator rejects
the new `content` and `signal` keys. Its REST detail reader passes them through.
The current core reads both old and new rows without a migration.

For new scanner recordings `producedAt` gives the detected start. Search and
replay order rows by sequence (`seq`). The feed uses `commitSeq`.
The optional payload member `signal` holds that `startedAt` (ISO) and `durationMs`
from the first to last accepted detections in the part's available input.
Rejected tracks and an overwritten start cannot extend that span. The summary adds
`signalDurationMs` to `fields` when available. Joined transmissions include
the gap between them. Pre-roll and the closing hang count only toward audio
length (`recording.durationMs` and the existing `durationMs` field).
Without signal timing the core uses the file start, then observation start,
then `finalizedAt` if both starts are unknown. `receivedAt` remains the time
Activity took the event. Older stored rows keep their original order and times.

#### Channels

A row's `channel` (`{ discoveryId, frequencyHz }`, since 2026-11-16) is the
channel it belongs to: `frequencyHz` is the channel's frequency (the owning
scanner discovery's, in whole Hz, never a measured carrier) and `discoveryId`
that discovery, or null. Scanner recording rows get it when they are stored (a
kept scanner recording, above). A scanner probe's receptions get the channel of
the discovery the probe was started for, followed to the discovery a merge
absorbed it into, with that discovery's frequency at the time of the reception;
a reception while no live discovery owns the probe has none. Receptions from
configured decoders have none yet. Other rows, and every row stored before,
have none. A row with a channel also carries the `channelHz` ref and, with a
discovery, the `discoveryId` ref (so `refs=discoveryId:<id>` finds it). It sits whole in the summary (about 190 bytes at
most; fields and title shrink first to keep the 4 KiB budget).

Channel queries (`GET /api/activity`, `POST /api/activity/facets` and the
WebSocket subscription's `query`; integer Hz):

- `channelHz`: the rows of that channel (`channel.frequencyHz` equal to it);
- `nearHz` with `toleranceHz` (0 to 1,000,000, default 6,250): the rows whose
  channel lies within the tolerance of `nearHz`, inclusive. `toleranceHz`
  without `nearHz`, or `channelHz` with `nearHz`, is a 400.

A row without `channel` matches by its own `frequencyHz`, within ±6,250 Hz
of the channel (`ACTIVITY_CHANNEL_FALLBACK_HALF_STEP_HZ`, half a 12.5 kHz
raster): from 6,250 Hz below, inclusive, to 6,250 Hz above, exclusive, so on a
12.5 kHz raster a row on the edge between two channels belongs to the upper
one only. On a finer raster (6.25 kHz, say) the windows of adjacent channels
overlap, and such an old row can match two adjacent `channelHz` queries. A row
with neither never matches. The answer says how its rows matched:
`channelMatch` is `exact` when every row of the snapshot in the query matched
by its stored channel, `mixed` when some matched by their frequency (the count
over those rows is labelled, not wrong). It is present only with a channel
query, on the list page and on the facets result. On the facets result it
covers the whole snapshot, also when the counts are truncated (`truncated`
true: rows past the scan cap still decide it).

#### Transmission ids

A row that belongs to a transmission names it (`tx_` and a 26-character ULID): a live
demodulator `analog-transmission` record has `payload.txId`, a kept scanner recording's
`recording-change` record has `payload.txId` (the transmission open at the file's first sample),
`payload.moreTxIds` (1 to 7 others open while the file was, never `txId`) and `payload.startedAt`
(the file's own first sample, ISO; the observation's start stays `observationStartedAt`), and a
digital-voice call row has `refs.txId` in its envelope. Each id is also a `txId` ref, so
`refs=txId:<id>` (and the same ref in `POST /api/activity/facets` and the WebSocket query) finds a
transmission's rows; a value that is not a transmission id is 400 `ACTIVITY_QUERY_INVALID`. Rows
stored before have none of these. The id is read from the record (`GET /api/activity/:eventId`),
not the summary.

### GET /api/activity/trails

Bulk position trails: one trail per entity, built from the stored decoder
receptions (`kind` `decoder-reception` with an `entityKey`) whose summary carries
a valid position, inside a `producedAt` window. One snapshot read: no cursor, no
paging. It covers what Activity stores, so aircraft and ship positions arrive at
most once per entity per 60 s (position coalescing) and nothing older than the
retained rows exists.

Query parameters (an unknown one is 400 `ACTIVITY_QUERY_INVALID`):

- `producedFrom`, `producedTo` — the window, both inclusive. `producedTo`
  defaults to now and `producedFrom` to `producedTo` minus 1 hour. The window may
  be empty (`from` equal to `to`) and at most 24 hours; `from` after `to` or a
  longer window is 400. Timestamps are strict ISO 8601 date-times with seconds
  and a `Z` or `±hh:mm` offset (fractions up to 9 digits), calendar-valid (no
  February 30, hour at most 23); anything else is 400. Search keeps its lenient
  parsing.
- `categories`, `protocols` — lists, as in search.
- `entityKey` — repeated, at most 64 values; never split on commas (entity keys
  may contain them).

Rows are read newest first (`producedAt`, then `commitSeq`, descending) and
their points accepted greedily, newest point time first, under four bounds
(the bounds count point times, so a flushed row heard earlier than the rows
stored after it is the older point; it waits until the scan passes its heard
time, about one coalescing window of rows):

| Bound        | Value   | When reached                                                                               |
| ------------ | ------- | ------------------------------------------------------------------------------------------ |
| `scan-rows`  | 200,000 | Rows examined, invalid ones included; the scan stops                                       |
| `points`     | 20,000  | Points over all trails; the scan stops                                                     |
| `entities`   | 2,000   | Trails; a row of a new entity is refused, the scan goes on for the accepted ones           |
| `per-entity` | 1,440   | Points in one trail (24 h at the 60 s coalescing interval); older points of it are refused |

So every trail holds the newest points of its entity in the window, and the
`entities` bound keeps the most recently heard entities. A trail whose
older in-window points were not returned has `truncated: true`; when the scan
stopped early (`scan-rows`, `points` or `time-limit`) the walk continues past the
stop, reading positions only for the returned trails not yet marked, to find those
with an older valid in-window row, so the flag is exact unless `time-limit` is
reported (see below). As arithmetic: at most 61 points per
entity per hour, so 300 aircraft over 1 hour is about 18,000 points, under the
20,000 cap. A busy store (about 520,000 rows a day) holds about 21,700 rows an
hour, so a 24-hour request reaches the scan cap after about the newest 9 hours. A
full response is about 1 MB (measured 1,012,271 bytes for 20,000 points in 2,000
trails).

**Response** (200) `ActivityTrails`: `producedFrom`, `producedTo` (the effective
window, ISO), `trails`, `pointCount`, `scannedRows`, `skippedRows` (rows in the
window whose stored position was missing or invalid: not finite, out of range or
exactly (0, 0)), `truncated`, `truncation` (the bounds that cut the result, in the
order `scan-rows`, `points`, `entities`, `per-entity`, `time-limit`; empty when
`truncated` is false), `retentionFloor` (ISO `producedAt` of the oldest stored row: no trail can
start earlier; null when the store is empty) and `generatedAt`. Trails are sorted
by their newest point descending, then `entityKey`. A trail is `{ entityKey,
category, protocol, points, truncated }`; `category` and `protocol` are those of
its newest point; `points` are `[producedAtMs, lat, lon, altM]` in ascending time
(`altM` null when the stored position has none). A flushed entity row (stored up
to 60 s after its latest held reception, see entity coalescing) is dated by its
`coalesced.lastSeenAt`, when its position was heard, so a fading aircraft's
last point is not drawn up to a minute late; the window still selects rows by
`producedAt`. From the 2026-10-16 core new rows carry `altM`
(see [Presentation](#presentation)); older rows are not backfilled and keep null.
Mesh trails were empty before the 2026-10-16 core, because Meshtastic receptions had no
position; new POSITION receptions now fill them.

```json
{
	"producedFrom": "2026-10-16T11:00:00.000Z",
	"producedTo": "2026-10-16T12:00:00.000Z",
	"trails": [
		{
			"entityKey": "icao:3C6444",
			"category": "aircraft",
			"protocol": "adsb",
			"points": [
				[1792148400000, 48.71, 2.36, null],
				[1792148460000, 48.79, 2.41, null]
			],
			"truncated": false
		}
	],
	"pointCount": 2,
	"scannedRows": 2,
	"skippedRows": 0,
	"truncated": false,
	"truncation": [],
	"retentionFloor": "2026-10-13T12:00:04.000Z",
	"generatedAt": "2026-10-16T12:00:00.012Z"
}
```

Trails use the same reader and admission as search (one read in flight per
caller, one executing at a time, so a trails read can delay other Activity reads,
by about 600 ms plus one step, a few ms). One 600 ms wall-time budget inside
the reader covers the scan and the check for older points. Both walk the window
newest first in steps of at most 4,096 index rows, whatever the filters match,
and read the clock between statements and before every row: the scan stops at
450 ms, leaving 150 ms for the check, and the check stops at 600 ms; the step in
progress finishes first (measured worst on the development Mac: 452 ms for
`protocols=ais` over 24 hours of 1,000,000 mostly ADS-B rows). When either runs
out the response is a normal 200 with the newest rows read so far,
`truncated: true` and `time-limit` in `truncation` (after the four bounds
above). Trails the check resolved keep an exact flag; trails it had no time to
check are marked `truncated: true`, so with `time-limit` a `true` flag means "may
have lost older points" while `false` stays exact. A filtered read over a long,
busy window can reach `time-limit` before it reaches older matching rows. Narrow
the window or the filters to see older points. The 1,000 ms reader deadline
(instead of search's 250 ms) is only a backstop: a read that passes it answers 429
`ACTIVITY_QUERY_TIMEOUT` with no partial result, and the reader worker is stopped
and a new one starts for the next query (within the reader's 5 s startup budget).
Errors are those of [Query and cursor errors](#query-and-cursor-errors).

### GET /api/activity/bandmap

Automatic band map: stored Activity rows counted per frequency bucket over a
`producedAt` window, from the rows' provenance frequency (see
[Provenance](#provenance)). One snapshot read: no cursor, no paging. Counts are
stored rows, not receptions: coalesced and dropped receptions are not counted, so
a bucket's `rows` is not a message rate.

Query parameters (an unknown one is 400 `ACTIVITY_QUERY_INVALID`):

- `producedFrom`, `producedTo` — the window, both inclusive, strict ISO 8601 as
  for trails. `producedTo` defaults to now, `producedFrom` to `producedTo` minus
  24 hours; at most 72 hours. Windows before 1970 are rejected.
- `minHz`, `maxHz` — inclusive range, decimal integers; default 0 to
  2,000,000,000. `maxHz` at most 100,000,000,000 and `maxHz - minHz` at most
  2,000,000,000; `minHz > maxHz` is 400.
- `bucketHz` — 1,000 to 1,000,000, default 12,500.
- `categories`, `protocols` — comma-separated or repeated. `protocols` matches the
  row's protocol column, as search does.

A bucket is `[startHz, startHz + bucketHz)` with `startHz = floor(hz / bucketHz) ×
bucketHz`. Rows are grouped by `protocol`, or by `kind` when the protocol is null.
Each bucket carries `startHz`, `rows`, `lastAt` (newest row), `protocols` (at most
8 groups, rows descending then name; each `{ protocol, category, rows, entities,
lastAt }`, `category` of the group's newest row), `otherRows` (rows of the groups
past the eighth; `rows` = the listed groups' rows + `otherRows`) and `topEntities`
(at most 3 `{ entityKey, rows }`). At most 1,000 buckets are returned: past that
the most recently active ones are kept (`lastAt` descending), returned in `startHz`
order, and `buckets` is added to `truncation`, with the rows of the dropped buckets
in `droppedRows`. `countedRows` is the rows placed in buckets before that cap;
`noFrequencyRows` is matched rows without a frequency (never bucketed); rows with a
frequency outside `minHz`..`maxHz` are neither counted nor returned.

**Response** (200) `ActivityBandMap`: `producedFrom`, `producedTo`, `minHz`,
`maxHz`, `bucketHz` (effective), `buckets` (`startHz` ascending), `scannedRows`,
`countedRows`, `noFrequencyRows`, `droppedRows`, `truncated`, `truncation` (in the
order `scan-rows`, `time-limit`, `buckets`), `coveredFrom`, `retentionFloor` and
`generatedAt`.

### GET /api/activity/timeline

Activity timeline: stored rows per time bucket and category over a window,
every kind included. Query parameters: `producedFrom`, `producedTo` (default the
last hour, at most 72 hours), `bucketMs` (10,000 to 3,600,000, default 60,000),
`categories`, `protocols` (comma-separated or repeated) and `entityKey` (repeated,
at most 64, never split on commas). Buckets are epoch-aligned (`startMs =
floor(ms / bucketMs) × bucketMs`) and dense: every bucket from the one holding
`producedFrom` to the one holding `producedTo` is present, empty ones with
`total: 0`. A window of more than 1,440 buckets is 400. Each bucket is `{ startMs,
total, counts }`, `counts` holding only the non-zero categories. **Response** (200)
`ActivityTimeline`: `producedFrom`, `producedTo`, `bucketMs`, `buckets`,
`totalRows` (the sum of the totals), `scannedRows`, `truncated`, `truncation`
(`scan-rows`, `time-limit`), `coveredFrom`, `retentionFloor` and `generatedAt`.

### Aggregate reads (band map and timeline)

Both reads walk the window newest first in steps of at most 4,096 index rows,
whatever the filters match, on the same reader and admission as search and
trails. Two bounds can cut a read, and either gives a normal 200 with
`truncated: true`:

- `scan-rows`: at most 250,000 index rows of the window are examined. The store
  holds at most 250,000 rows (about 11.5 hours of the documented reception mix of about
  520,000 rows a day), so this binds only when the store is above its cap between
  prune passes.
- `time-limit`: a 600 ms wall-time budget, checked before every statement.

`coveredFrom` says how far back the counts are exact: they are exact for rows
produced at or after it. It equals `producedFrom` when the read is complete, and is
later when a bound stopped it (the oldest step boundary fully examined; under
`scan-rows`, 1 ms above the newest row left unexamined). When the budget is spent
before any row was examined it is `producedTo` + 1 ms, which is outside the window
on purpose: nothing in it is exact. Show the
part before `coveredFrom` as incomplete rather than as no activity. `retentionFloor`
is the `producedAt` of the oldest stored row (null when the store is empty); nothing
older exists.

The 1,000 ms reader deadline is a backstop, as for trails: past it the answer is
429 `ACTIVITY_QUERY_TIMEOUT` and the reader worker is restarted. Activity disabled
is 404 `ACTIVITY_DISABLED`; an unavailable store is 503 `ACTIVITY_UNAVAILABLE`.
Other errors are those of [Query and cursor errors](#query-and-cursor-errors). In
protected mode both are ordinary reads (an authenticated session or device, like
every other read). A client should poll them at most every 30 s or so: they are
snapshots, not live feeds, and each read occupies the single reader.

Measured on the development Mac with 250,000 rows scanned (load average 8 to 14,
2026-10-16): band map about 370 to 490 ms (earlier runs 355 to 470 ms), timeline about
220 to 245 ms for 72 h in 180 s buckets and 225 to 230 ms for 24 h in 60 s buckets
(1,440 buckets; about 384 ms in an earlier loaded run). Budgets are restated as
measured, not optimised: on the worst row packing a band map stops at the 600 ms
budget with `time-limit` and still answers 200. A window holding exactly 250,000
rows is complete (a one-row probe finds nothing left), not `scan-rows`. Raspberry Pi
figures are not measured yet. Response size: a busy station has a few hundred
active 12.5 kHz buckets (about 0.1 to 0.2 MB). The worst case, 1,000 buckets each
with 8 groups of 64-character protocols and 3 entity keys of 128 characters, is
about 1.9 MB of plain ASCII (measured 1,894,277 bytes) and about 2.8 MB when every
character needs JSON escaping (measured 2,766,767 bytes). The largest timeline
(1,440 buckets) is about 98 kB. Both routes are exempt from the 512 KiB search page
budget, as trails.

### GET /api/activity/:eventId

One stored record: `kind`, decimal `commitSeq`, and `payload` (the envelope,
including `outputType` and `decodedData`). 404 `NOT_FOUND` when the id is
absent. 400 `ACTIVITY_QUERY_INVALID` when the id is not a valid event id.

A digital call's row (`decoder-reception` with `outputType` `call_start` or
`call_end`) names its recording file only when its own stored call output
proves the call clear and the file is one the recordings route may serve. For
an unproven or encrypted call, every file reference is left out of the answer:
`decodedData.wavFile`, any field or `decodedData` member naming a `.wav` file or
a `dsd~` key, and a `recording` link. A row stored by an older core is answered
the same way. This is the rule the `raw` block of `GET /api/transmissions/:ref`
applies to the same row.

### POST /api/activity/facets

Body `{ "query": { }, "dimensions": ["kind"] }`. Dimensions are `category`,
`protocol`, `decoderId`, `sourceId`, `kind` and `channel` (at most six,
unique). `channel` counts rows per channel frequency (decimal Hz); null counts
the rows without a stored channel. One read with a `nearHz` query gives the
channel, each neighbour and the nearby total; while at most 32 channels match,
the `channel` counts sum to the rows the same query lists unless
`hasRecording` is affected by a withheld link (see [Recording links](#recording-links)).
**Response** (200): `facets`, `scanned`, `truncated`, `snapshot`, and
`channelMatch` with a channel query. The scan stops at 50,000 rows and 32
values per dimension.

### GET /api/activity/status

**Response** (200): `{ "enabled": true, "stats": { ... } }` with admitted,
committed, dropped (`rate-limited`, `queue-full`, `store-paused`,
`write-failed`, `closed`), `excludedTelemetry`, `coalescedPositions` (receptions
merged into their entity's row; see entity coalescing), `coalesceDeferrals`,
`coalesceMergeFailures` and `coalesceSuperseded` (see entity coalescing), queue depth, `rows`,
`dbBytes`, `paused` and `writer` (`running` or `stopped`). `closed` counts
admits rejected after the writer has stopped. A write timeout stops the
writer for the session and does not count those rows as lost. 500
`ACTIVITY_STATUS_UNAVAILABLE` only if a ready store has no stats provider.

From the 2026-10-30 core `stats.lifecycle` says where the store is (older cores
omit it; an older core answers this route 503 when the store did not open):

- `state`: `opening` (an open attempt is running), `retrying` (the last attempt
  failed; the next one is at `nextAttemptAt`), `available`, or `unavailable` (a
  failure a retry cannot fix).
- `reason`: the last failed attempt's code (`ACTIVITY_UNAVAILABLE`,
  `ACTIVITY_STORE_LOCKED`, `ACTIVITY_SCHEMA_MISMATCH`, `ACTIVITY_OPEN_TIMEOUT`),
  null when `available` or before any failure. Never the error text.
- `attempts`: open attempts this session, the running one included.
- `nextAttemptAt`: ISO time of the next attempt while `retrying`, else null.
- `droppedWhileClosed`: receptions and transmissions not stored because the
  store was not open.

While `state` is not `available`, the store counters in `stats` are zero and
`writer` is `stopped`.

```json
{
	"enabled": true,
	"stats": {
		"rows": 0,
		"writer": "stopped",
		"lifecycle": {
			"state": "retrying",
			"reason": "ACTIVITY_OPEN_TIMEOUT",
			"attempts": 1,
			"nextAttemptAt": "2026-10-30T12:00:05.000Z",
			"droppedWhileClosed": 12
		}
	}
}
```

From the 2026-10-16 core `stats` also has two optional fields (older cores omit them):

- `floodCopies`: Meshtastic flood copies not stored (see Meshtastic flood copies
  above). They are not losses and are not in `dropped`.
- `retention`: `policy` (configured), `effective` (in force: `oldest-first` after
  a failed counter scan), `shares` (largest first by `rows`, then `key`
  ascending; at most 64), `sharesTruncated` (more than 64 shares exist) and
  `prefixFallbackSteps` (indivisible-row and prefix steps this session; 0 under
  `oldest-first`). Each share has `key`, `rows`, `bytes` (summed record bytes,
  not on-disk bytes) and `oldestReceivedAt` (null when unknown). See
  [Retention](#retention).

```json
{
	"enabled": true,
	"stats": {
		"admitted": 182340,
		"committed": 151020,
		"duplicates": 0,
		"dropped": {
			"rate-limited": 0,
			"queue-full": 0,
			"store-paused": 0,
			"write-failed": 0,
			"closed": 0
		},
		"excludedTelemetry": 912,
		"coalescedPositions": 29480,
		"coalesceDeferrals": 0,
		"coalesceMergeFailures": 0,
		"coalesceSuperseded": 0,
		"floodCopies": 1840,
		"queueDepth": 0,
		"queueBytes": 0,
		"dbBytes": 254803968,
		"walBytes": 4120032,
		"rows": 151020,
		"oldestReceivedAt": "2026-10-13T09:12:04.000Z",
		"pruneWatermark": "212877",
		"paused": false,
		"writer": "running",
		"retention": {
			"policy": "fair-share",
			"effective": "fair-share",
			"shares": [
				{
					"key": "decoder:readsb",
					"rows": 50910,
					"bytes": 49120330,
					"oldestReceivedAt": "2026-10-16T06:22:40.000Z"
				},
				{
					"key": "decoder:direwolf",
					"rows": 50890,
					"bytes": 51002114,
					"oldestReceivedAt": "2026-10-15T16:10:02.000Z"
				},
				{
					"key": "decoder:lora-meshtastic",
					"rows": 43150,
					"bytes": 40788210,
					"oldestReceivedAt": "2026-10-13T09:12:04.000Z"
				},
				{
					"key": "decoder:multimon-ng",
					"rows": 6070,
					"bytes": 4911502,
					"oldestReceivedAt": "2026-10-13T09:14:51.000Z"
				}
			],
			"sharesTruncated": false,
			"prefixFallbackSteps": 0
		}
	}
}
```

### Query and cursor errors

The reader worker has its own 5 s startup budget. The 250 ms deadline (1,000 ms
for trails) starts only after the reader is ready. A reader that cannot start is
`ACTIVITY_QUERY_FAILED`.

| Code                          | HTTP | When                                                                                                                    |
| ----------------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------- |
| `ACTIVITY_DISABLED`           | 404  | `activity.enabled` is false                                                                                             |
| `NOT_FOUND`                   | 404  | Detail id is not in the store                                                                                           |
| `ACTIVITY_UNAVAILABLE`        | 503  | Enabled, but the store did not open. `reason` says why                                                                  |
| `ACTIVITY_QUERY_INVALID`      | 400  | Bad query, trails window or timestamp, facet list, event id or subscribe message                                        |
| `ACTIVITY_CURSOR_INVALID`     | 400  | Cursor does not verify. `reason`: `invalid-cursor`                                                                      |
| `ACTIVITY_SNAPSHOT_RESET`     | 409  | `reason`: `cursor-expired`, `store-changed`, `query-changed`, or `snapshot-reset`                                       |
| `ACTIVITY_CURSOR_GAP`         | 410  | `lastSeq` is strictly below the prune watermark. A cursor exactly at the watermark is not a gap. `reason`: `cursor-gap` |
| `ACTIVITY_QUERY_BUSY`         | 429  | The caller holds 4 reads or the shared queue of 8 is full. Sends `Retry-After: 1`                                       |
| `ACTIVITY_QUERY_TIMEOUT`      | 429  | The read passed its deadline (250 ms; 1,000 ms for trails, band map and timeline) after the reader was ready            |
| `ACTIVITY_QUERY_FAILED`       | 500  | The reader did not start, the reader failed, or the store read failed                                                   |
| `ACTIVITY_QUERY_CLOSED`       | 503  | The query service is closed                                                                                             |
| `ACTIVITY_RECORD_CORRUPT`     | 500  | A stored record failed validation                                                                                       |
| `ACTIVITY_STATUS_UNAVAILABLE` | 500  | Status was requested without a stats provider                                                                           |

Cursor failures include `reason`. A query hash ignores `order` and paging, so
a reconnect must send the same `query` as the cursor. A changed query is
`query-changed`, not a silent filter change. Delivering a row twice is
harmless; losing one is not.

#### Retention holes

Holes: a retention step can delete rows that are not the oldest (fair-share
retention removes rows from the largest share). Paging and replay never skip such
a row silently:

- A page continuation fails with 409 `ACTIVITY_SNAPSHOT_RESET`, `reason:
"snapshot-reset"`, when retention opened a hole after the first page was read.
  Start a new search.
- A replay (REST `replayCursor` or WebSocket cursor) resets with `cursor-gap`
  when a hole opened above its position, that is, a row it had not delivered was
  deleted. A hole only at or below its position is adopted and the replay
  continues. A live follower at the committed head is never reset by holes.
- A page or replay started after a reset is not reset again unless a new hole
  opens. Tokens and cursors issued before the 2026-10-16 core read as "no holes seen". Facets and
  detail lookups are unaffected; no frame, reason or DTO changed.

Under the `oldest-first` policy no holes open, so these resets do not happen.
Under cap pressure with several shares, expect more `snapshot-reset` and
`cursor-gap` than before.

### WebSocket

`activity` is not a channel of `subscribe`. Clients send:

```json
{
	"type": "activity:subscribe",
	"id": "live",
	"query": {},
	"cursor": "<optional>"
}
```

```json
{ "type": "activity:unsubscribe", "id": "live" }
```

`id` matches `^[A-Za-z0-9_-]{1,64}$`. `query` is the same object as the REST
search query. `cursor` is a `replayCursor` or a cursor from an earlier
`activity:records` / `activity:progress` frame. Omit it to follow new commits
only.

Server frames use `channel: "activity"` and are sent on the socket directly.
They do not enter the replaceable telemetry queue. Each message is
`{ type, channel: "activity", data }`. There is no `activity:frame` wrapper.
Types:

- `activity:subscribed` — `{ id }`
- `activity:renamed` — an array of Activity event IDs, once per subscribed socket when a
  commit identifies recordings. More than four changes in a commit give an empty array.
  Refresh facets and use `GET /api/activity/:eventId` for IDs already displayed or held.
  The hint has no replay cursor and is never replayed.
- `activity:records` — `{ id, items, scannedThrough, cursor }`
- `activity:progress` — `{ id, scannedThrough, cursor }` when a page was empty
- `activity:reset` — `{ id, reason }` (`invalid-cursor`, `cursor-expired`,
  `store-changed`, `query-changed`, `cursor-gap`, `reader-failed`).
  `snapshot-reset` is not sent; replay reports that case as `cursor-gap`.
  `reader-failed` ends the subscription when a read fails. The subscription
  ends.
- `activity:unsubscribed` — `{ id }`
- `activity:closed` — `{ reason: "resumable", cursors: { "<id>": "<cursor>" } }`
  when this client's activity queue passes 256 messages or 1 MiB. `cursors`
  maps each subscription id to the last cursor that subscription delivered.
  The socket then closes. Reconnect each subscription with its own cursor.
- `error` — `{ code, message, id? }`. Disabled sockets get
  `ACTIVITY_DISABLED`. An enabled store that did not open gets
  `ACTIVITY_UNAVAILABLE`. A bad message gets `ACTIVITY_QUERY_INVALID`. A
  second subscription with the same id, or more than 2 per connection or 8
  on the process, gets `ACTIVITY_QUERY_BUSY`.

These frames are not "Invalid message format". The CLI never sends
`activity:subscribe`. A frame with `channel: "activity"` or a type starting
with `activity:` is ignored there and does not increment its invalid-frame
count.

## Transmissions

### GET /api/transmissions/:ref

One transmission, read only. `ref` is a transmission id (`tx_<ULID>`) or an alias of one of its
artefacts: `rec:<recording key>`, `evt:<Activity event id>` or `obs:<scanner observation id>`
(at most 520 characters, no whitespace). URL-encode it. In protected mode it is behind the same
admission as `GET /api/recordings`: a request without it is denied (401) before the ref is
read, so a held, an unknown and a malformed ref answer alike.

- 400 `TRANSMISSION_REF_INVALID`: not one of those forms.
- 404 `TRANSMISSION_NOT_FOUND`: nothing the core holds names it.
- 503 `TRANSMISSIONS_UNAVAILABLE`: the read failed, including an Activity read that failed (or
  was refused, e.g. busy) when nothing else resolved the ref: the core cannot tell it is unknown.

The core looks in its in-memory transmission registry first (it holds open transmissions and the
recently closed ones). An alias it does not hold is resolved through its artefact: a `rec:` key's
catalogue item, an `evt:` row's stored record. For the id it then reads the Activity rows on the
`txId` ref (at most 16, of which at most 4 records are read) and the catalogue's files whose facts
name it. An `obs:` alias resolves only while the registry holds its transmission (it is in memory
only: once the registry drops the transmission, or after a restart, an `obs:` ref is 404 even when
the observation's files and rows remain; reach them by `rec:` or `evt:`), and a `tx_` id only while
the registry, an Activity row or a kept file names it. A digital call reached by `evt:` or
`rec:` whose row carries no id (stored before ids) is read through the call's own Activity ref
instead (its `callId`, or the file's `recordingId`; one search of at most 16 rows), so its
decoder link counts as it does for a call with an id.

**Response** (200), a `TransmissionDto` (`packages/api-types/src/transmissions.ts`):

- `id`: the transmission id; null for an artefact stored before ids (reached by its alias).
- `refs`: `recordingKeys`, `eventIds`, `observationId` (the earliest observation), `discoveryId`,
  `ownerDiscoveryId`, `operationId`.
- `kind` (`voice-analog`, `voice-digital`, `unknown`), `recordingKind` (the first listed file's
  catalogue kind), `protocol`, `sourceId`, `channel` (`hz` the channel, `measuredHz` the recorded
  centre, `name` null).
- `startedAt`, `endedAt`, `durationMs`: the registry's, else the stored record's own fields.
  When a retune or source loss cuts a transmission with active observations, its end includes
  the time until that cut. A wait for a rollover after the last observation ended adds no duration.
  `close` (`{ reason, complete }`) while the registry holds it, else null. `part` from the file.
- `tone` (analog only): `heard`, `none` or `not-measured` with a `why`. A heard tone wins over
  `none` and `not-measured` whichever producer heard it (`from` names it: `recorder` or
  `live-demod`). When the recorder and the live demodulator (or two of the recorder's files) heard
  different tones, the recorder's first heard tone is the one shown and the reading is marked
  ambiguous internally (the DTO does not carry the mark yet). `none` comes only from the recorder
  (a kept file whose facts say no tone); the live demodulator hearing none reads `not-measured`
  with `why: "live-none"`.
- `identity` (digital: `talkgroup`, `radio`), `verdict` (`speech`, `keptBy`, `itemCut`),
  `admission` (the facts' numbers).
- `artefacts`: the audio files the recordings routes serve (none in legacy mode). A digital call
  lists its file only when the decoder linked it to the call row (a call it proved clear).
- `privacy`: null for analog; for a digital call `encrypted` (the registry noted it or the call
  row's `encrypted` field is true), else `clear` exactly when one of its decoder call rows
  (`decoder-reception`) links a file in its `recording` (dsd-fme links only a file it proved
  clear), else `unproven` (no audio is listed). A file's catalogue entry alone never makes a call
  clear. The web mock follows the same rule.
- `noAudioReason`: why nothing was recorded when the registry noted it (`refused:slots`,
  `refused:cpu`, `encrypted`, `unclean`, `noise`). A scanner recording can finish after the last
  observation closes. Its final noise verdict can then fill in a missing reason while the registry
  still holds the transmission. A linked recording clears the reason.
- `group`: `{ id, heuristic: false, members }`, the transmissions of the same channel run that
  the registry still holds (at most 64); null once it no longer holds it.
- `gone`: `activity` (a named row is gone) and `audio` (a named file is no longer listed).
- `copy` (analog recordings only; absent from older cores): `{ of, copies, copiesTotal }`, from the
  catalogue's `copyOf` links only. `of` (`{ ref, hz }`: the original's transmission ref, or its
  `rec:` alias, and frequency) when this recording is a copy; `copies` the listed copies of this
  recording (`{ ref, hz, recordingKey, evidence }`, at most 8; `copiesTotal` counts them all).
  Null when neither, and for digital calls.
- `raw`: the catalogue item, stored record and facts as read (Details only). For a digital call
  that is not clear, `raw.recording` and `raw.facts` are null and `raw.activity` names no file
  (as `GET /api/activity/:eventId` answers the same row).
- `signal`, `sameTime` and `channelSummary` are null: not computed yet.

## WebSocket API

Each connection has a 1 MiB outbound payload budget across the application queue
and WebSocket buffer, with at most 256 messages waiting in the application queue.
Messages remain FIFO. A client exceeding either limit, including with a single
oversized event, is terminated independently of other clients. Pending queues
are checked every 100 ms while connections exist; this is not a delivery deadline.

The server sends WebSocket protocol pings every 30 seconds and terminates a
connection that has not answered by its next heartbeat. Browsers and standard
WebSocket libraries normally answer protocol pings automatically. This does not
require a new JSON message type.

After disconnecting, reconnect and resubscribe, then refresh state through REST.
Events missed on these telemetry channels are not replayed, and snapshot/event
ordering is not yet guaranteed. SSE is not implemented. Activity, when enabled,
replays from a cursor on its own channel; see [Activity](#activity). See
[the API roadmap](ROADMAP.md#4-api-and-event-foundation-for-multiple-clients).

### Connection

```javascript
const ws = new WebSocket("ws://localhost:9000/ws")

ws.onopen = () => {
	// Subscribe to channels
	ws.send(
		JSON.stringify({
			type: "subscribe",
			channels: [
				"decoders",
				"sources",
				"metrics",
				"health",
				"fanout",
				"live-audio",
				"digital-voice",
				"resources",
				"tuner",
				"scanner",
				"spectrum",
				"bandplans",
			],
		}),
	)
}

ws.onmessage = event => {
	const msg = JSON.parse(event.data)
	console.log(msg.type, msg.data)
}
```

### Client Messages

#### Subscribe

```json
{
	"type": "subscribe",
	"channels": [
		"decoders",
		"sources",
		"metrics",
		"health",
		"fanout",
		"live-audio",
		"digital-voice",
		"resources",
		"tuner",
		"scanner",
		"spectrum",
		"bandplans"
	]
}
```

Channels: `decoders`, `sources`, `metrics`, `health`, `fanout`, `live-audio`,
`digital-voice`, `resources`, `tuner`, `scanner` (signal discovery scanner,
[SCANNER.md](SCANNER.md)), `spectrum` (core waterfall frames, opt-in),
`bandplans` (band-plan change notices, see [Bandplans channel](#bandplans-channel)),
`vessels` (AIS vessel state, see [Vessels channel](#vessels-channel)), `aprs`
(APRS stations, objects and items, see [APRS channel](#aprs-channel)), `mesh`
(Meshtastic nodes, see [Mesh channel](#mesh-channel)), `aircraft` (ADS-B aircraft, see
[Aircraft](#aircraft)), `operator-data` (see [Operator data](#operator-data)) and
`recordings` (protected mode only, see [GET /api/recordings](#get-apirecordings)).
`activity` is not one of these channels. It uses `activity:subscribe` and
`activity:unsubscribe`. See [Activity](#activity).

`spectrum` takes optional per-client options on `subscribe`. Without options
the client gets the default profile (`scanner.ws.spectrumHz` ×
`scanner.ws.spectrumBins`, 10 Hz × 512) on every eligible source; with
`options.spectrum` it selects one source and one profile:

```json
{
	"type": "subscribe",
	"channels": ["spectrum"],
	"options": { "spectrum": { "sourceId": "rtl", "hz": 25, "bins": 2048 } }
}
```

- `hz` is snapped to 0.5 and clamped to 0.5–25; `bins` is rounded and
  clamped to 128..`limits.bins.max` (2048 with the default summary budget;
  up to 8192 where the host bins cap and `scanner.ws.spectrumSummaryBins`
  allow, since 2026-10-16); omitted fields take the default's values.
- One source and one profile per client. Subscribing again switches without a
  gap; subscribing without options returns to the default selection.
  `unsubscribe` or a disconnect releases the demand.
- Rapid re-subscribes coalesce: only the latest request is answered; superseded
  ones get no reply.
- The answer is a `spectrum:profile` ack, then one `snapshot: true` frame per
  source (current state, not a replay of missed messages), then live frames.
- `averaging` (optional, since 2026-10-13): exponential average over n frames of the
  profile, per bin in dBFS after each frame's max-hold:
  `avg = avg + (frame − avg) / n`, seeded with the first frame and restarted
  on a new epoch, stream or bin layout. Rounded and clamped to 1–32; absent or
  1 is off. It is part of the profile: clients with equal `hz`, `bins` and
  `averaging` share one frame build, and an averaged profile counts against
  `scanner.ws.spectrumMaxProfiles`. A subscribe that omits `averaging` is
  never served an averaged profile.
- `backfillMs` (optional, since 2026-10-13, opt-in): replay up to this many ms of recent
  frames after the ack. Rounded and clamped to 0–10000; absent or 0 means no
  backfill and the subscribe behaves exactly as before. It is per subscribe
  and not part of the profile. See [spectrum:frame](#spectrumframe) for the
  delivery order and bounds.
- A client that sends neither option receives exactly the messages it did
  before the 2026-10-13 core.

#### Unsubscribe

```json
{
	"type": "unsubscribe",
	"channels": ["metrics"]
}
```

### Server Messages

[Decoder output](#decoderoutput) · [Sources](#sourceconnected) · [Tuner](#tunercommand-sent) ·
[Metrics](#metrics) · [Fanout](#fanoutsnapshot) · [Live audio](#live-audiolevel) ·
[Digital voice](#digital-voicecall) · [Scanner](#scanner-channel) · [Spectrum](#spectrum-channel) ·
[Band plans](#bandplans-channel) · [Vessels](#vessels-channel) · [APRS](#aprs-channel) ·
[Mesh](#mesh-channel) · [Subscription reply](#subscribed) · [Errors](#error)

#### decoder:output

Emitted when a decoder produces output.

```json
{
	"type": "decoder:output",
	"channel": "decoders",
	"data": {
		"decoderId": "dsd-main",
		"output": {
			"timestamp": "2026-01-09T14:23:45.123Z",
			"decoder": "dsd-main",
			"type": "call",
			"data": {
				"talkgroup": 1234,
				"source": 5678,
				"mode": "DMR",
				"duration": 12.5
			}
		}
	}
}
```

The `output.type` field is the discriminator — switch on it to route per-decoder payloads. Known values include `call`, `call_start`, `call_end`, `signal`, `aircraft`, `ship`, `acars`, `vdl2`, `aprs`, `meshtastic`, plus generic `sync`, `decode`, `error`, `stats`.

##### dsd-fme calls (types: `call_start`, `call_end`)

Both carry `callId` (shared by the pair and by `digital-voice:call`) and
`startedAt` (ISO 8601, the call's first decoded line). `call_start` also carries
`encrypted`; `call_end` carries `endedAt` and `flags.encrypted`. `duration` is
exactly `endedAt - startedAt`. A call ended by the fallback timeout
(`flags.timeout: true`) has `endedAt` at its last decoded line, so the event is
published about `callTimeoutMs` (4 s) after `endedAt`: compare the fields, not
event arrival times.

```json
{
	"type": "call_end",
	"decoder": "dsd-fme",
	"timestamp": "2026-10-09T13:38:49.726Z",
	"data": {
		"callId": "dsd-fme-mg1x2abc-2",
		"startedAt": "2026-10-09T13:38:38.413Z",
		"endedAt": "2026-10-09T13:38:45.665Z",
		"protocol": "dmr",
		"talkgroup": 9,
		"source": 2060945,
		"slot": 1,
		"duration": 7252,
		"dmr": { "cc": 1 },
		"quality": { "crcErrs": 0, "fecErrs": 12 },
		"flags": {
			"encrypted": false,
			"timeout": true,
			"badSignal": false,
			"falsePositiveSuppressed": false
		}
	}
}
```

##### Meshtastic packet (type: `meshtastic`)

Emitted by the `lora-meshtastic` decoder. `from`/`to`/`id` are 32-bit unsigned ints; `to === 0xFFFFFFFF` (4294967295) marks broadcast destinations. `payloadB64` is the AES-CTR-decrypted Meshtastic `Data.payload` (decode with the per-portnum protobuf — e.g. portnum `1` is `TEXT_MESSAGE_APP` UTF-8 text). `viaMqtt` and `priority` are present only when set on the originating frame.

```json
{
	"type": "decoder:output",
	"channel": "decoders",
	"data": {
		"decoderId": "meshtastic-eu",
		"output": {
			"timestamp": "2026-05-15T14:23:45.123Z",
			"decoder": "meshtastic-eu",
			"type": "meshtastic",
			"data": {
				"from": 3735928559,
				"to": 4294967295,
				"id": 1234567890,
				"channel": 8,
				"hopLimit": 2,
				"hopStart": 3,
				"wantAck": false,
				"portnum": 1,
				"payloadB64": "SGVsbG8gV29ybGQ=",
				"payloadLen": 11,
				"rxRssi": -97,
				"rxSnr": 6.5,
				"rxTime": "2026-05-15T14:23:45.012Z",
				"frequency": 869525000,
				"bw": 250000,
				"sf": 11,
				"cr": 5
			}
		}
	}
}
```

#### decoder:started

```json
{
	"type": "decoder:started",
	"channel": "decoders",
	"data": {
		"id": "dsd-main",
		"pid": 1234
	}
}
```

#### decoder:stopped

```json
{
	"type": "decoder:stopped",
	"channel": "decoders",
	"data": {
		"id": "dsd-main",
		"exitCode": 0
	}
}
```

#### decoder:status

Full decoder status whenever a decoder starts, stops, errors, changes health,
schedules a restart, or exhausts its restarts. `data` is byte-for-byte the
`GET /api/decoders/:id` body (including `caps`, `lastError`, `restartCount`,
`sourceId`, `targetFrequenciesHz`, `idleTimeoutMs`). Lifecycle-driven only — no
periodic cadence. After a stop or process exit, a final `decoder:status` is sent
once cleanup (unassigning the source) has finished, so the last message for a
stopped decoder carries the unwired state (e.g. no stale `sourceId`). Expect
more than one `decoder:status` per transition; always apply the latest.

```json
{
	"type": "decoder:status",
	"channel": "decoders",
	"data": {
		"id": "acars",
		"type": "acarsdec",
		"running": false,
		"health": "running",
		"uptime": 0,
		"stats": { "bytesIn": 0, "eventsOut": 0, "errors": 0 },
		"lastOutputAt": null,
		"restartCount": 8,
		"rateAssessment": {
			"verdict": "unknown",
			"reasonCode": "unknown-requirements"
		},
		"sourceId": "rtl-pi",
		"idleTimeoutMs": 30000,
		"lastError": {
			"kind": "exit",
			"message": "Process exited unexpectedly (code 1)",
			"at": "2026-10-08T12:00:00.000Z"
		},
		"caps": {
			"input": "iq",
			"output": "text",
			"integrationPattern": "pure_consumer"
		}
	}
}
```

#### decoder:created

On the `decoders` channel when a decoder is added at runtime (scanner probes;
`owner: "scanner"`, `ephemeral: true`). `decoder` is the
`GET /api/decoders/:id` body. Add the row.

```json
{
	"type": "decoder:created",
	"channel": "decoders",
	"data": {
		"decoderId": "scan-t6q4m3x-dmr-1",
		"decoder": {
			"id": "scan-t6q4m3x-dmr-1",
			"type": "dsd-fme",
			"owner": "scanner",
			"scannerJobId": "j_01JA2T6Q4M3XZ8R6V5W2NKD7QH",
			"ephemeral": true
		}
	}
}
```

#### decoder:removed

On the `decoders` channel when a runtime decoder is removed. Drop the row and
any cached `decoder:status`.

```json
{
	"type": "decoder:removed",
	"channel": "decoders",
	"data": {
		"decoderId": "scan-t6q4m3x-dmr-1",
		"removedAt": "2026-10-10T14:02:20.000Z"
	}
}
```

#### decoder:health

`health` is the decoder's published health, the same value `GET /api/decoders`
shows: a parent with placement workers reads `running` while one of them decoded
within the idle timeout, even if its own process is idle. Sent when that value
changes (a worker's output lifting an idle parent is sent by the next health
check).

```json
{
	"type": "decoder:health",
	"channel": "health",
	"data": {
		"id": "dsd-main",
		"health": "degraded",
		"previousHealth": "running",
		"reason": "No output for 30 seconds"
	}
}
```

#### source:connected

```json
{
	"type": "source:connected",
	"channel": "sources",
	"data": {
		"sourceId": "rtl-pi"
	}
}
```

#### source:disconnected

```json
{
	"type": "source:disconnected",
	"channel": "sources",
	"data": {
		"sourceId": "rtl-pi",
		"error": "Connection reset by peer"
	}
}
```

#### source:status

Full source status including `activity` (sample freshness). `data` is identical
to one `GET /api/sources` item. Cadence, per source:

- on a lifecycle event (`connected`, `disconnected`, `error`, `ended`,
  `caps-changed`, rate-truth or signal-flat flag raised/cleared, a `feed` pause,
  resume or failed resume) when the state actually changed (a drifting
  `rateMismatch.measuredSampleRateHz`, `signalFlat.levelDbfs` or
  `signalLevelDbfs` alone does not emit);
- within 1 s of a time-based state change (`connected`, `activity.state`,
  `lastError`, `reconnectAttempts`, `caps`, `available`, assignments, `feed`) — changes
  in counters such as `bytesReceived` or `activity.sampleAgeMs` alone do not emit;
- a heartbeat every 10 s (0.1 msg/s per source) refreshing counters;
- nothing while no client subscribes to `sources`; whenever the subscriber
  count rises (first or additional client) the next publish sends a snapshot of
  every source (already-connected clients receive it too).

```json
{
	"type": "source:status",
	"channel": "sources",
	"data": {
		"id": "rtl-pi",
		"type": "rtl_tcp",
		"url": "192.0.2.50:1234",
		"connected": true,
		"activity": {
			"state": "stale",
			"lastSampleAt": "2026-10-08T12:00:00.000Z",
			"sampleAgeMs": 12400,
			"timeoutMs": 10000
		},
		"bytesReceived": 847000000,
		"dataRate": 4800,
		"reconnectAttempts": 0,
		"caps": {
			"kind": "iq",
			"sampleRate": 2400000,
			"format": "U8_IQ",
			"exclusive": false
		},
		"assignments": [
			{
				"decoderId": "dmr",
				"sourceId": "rtl-pi",
				"assignedAt": "2026-10-08T11:00:00.000Z"
			}
		],
		"consumers": 2,
		"available": true
	}
}
```

#### source:caps-changed

Emitted when source capabilities change dynamically (e.g., sample rate changed via TunerRelay).

```json
{
	"type": "source:caps-changed",
	"channel": "sources",
	"data": {
		"sourceId": "rtl-pi",
		"caps": {
			"kind": "iq",
			"sampleRate": 2400000,
			"format": "U8_IQ",
			"exclusive": false
		}
	}
}
```

#### source:removed

Sent once on the `sources` channel when a source is removed (`DELETE
/api/sources/:id`). Clients drop the row and any cached `source:status`. No
further `source:status` or `source:disconnected` follows for that `sourceId`
(a later `POST /api/sources` with the same id starts a fresh lifecycle).
`removedAt` is an ISO 8601 timestamp. A reconnect or shutdown does not emit it.

```json
{
	"type": "source:removed",
	"channel": "sources",
	"data": {
		"sourceId": "rtl-pi",
		"removedAt": "2026-10-09T12:34:56.789Z"
	}
}
```

#### tuner:state-changed

On the `tuner` channel, `data` contains `{ sourceId, state }`. The state includes
the same [passive gain advice](#passive-gain-advice) as the tuner GET routes.
A suggestion appearing or clearing sends a state change without a tuner command.
The five-second observations themselves send no events.

#### tuner:command-sent

On the `tuner` channel after a tuner command was written to an rtl_tcp source.
`origin` (optional) says who issued it: `"rest"` (the REST API), `"scanner"`
(a sweep through the scanner's lease), `"replay"` (desired state re-sent on
reconnect) or `"config"` (the source's configured gain mode, gain or AGC
flag written on a new connection; see [Tuner](#tuner)). It is absent for writes whose origin is not tagged. Relay (SDR++)
commands do not pass through here.

```json
{
	"type": "tuner:command-sent",
	"channel": "tuner",
	"data": {
		"sourceId": "rtl",
		"command": "set-frequency",
		"value": 446000000,
		"origin": "scanner"
	}
}
```

#### metrics

Emitted every ~5 seconds.

```json
{
	"type": "metrics",
	"channel": "metrics",
	"data": {
		"timestamp": "2026-01-09T14:23:45.123Z",
		"sources": {
			"rtl-pi": {
				"bytesReceived": 847000000,
				"dataRate": 4096000
			}
		},
		"decoders": {
			"dsd-main": {
				"bytesIn": 423000000,
				"eventsOut": 847
			}
		}
	}
}
```

#### fanout:snapshot

Backpressure status snapshot.

```json
{
	"type": "fanout:snapshot",
	"channel": "fanout",
	"data": {
		"timestamp": "2026-01-09T14:23:45.123Z",
		"totalBytesWritten": 847000000,
		"droppedBytesTotal": 0,
		"backpressureActiveCount": 0,
		"branches": [
			{
				"id": "dsd-main",
				"bufferedBytes": 1024,
				"droppedBytesTotal": 0,
				"backpressure": false
			}
		]
	}
}
```

#### live-audio:level

On the `live-audio` channel while the live demodulator runs, published at
10 Hz. `channelPowerDbfs` and `noiseFloorDbfs` are `null` until the
first complete IQ block; `thresholdDbfs` is the threshold in effect. `squelchOpen`
is stage 1; the optional `autoSquelch` is the evidence gate at the measured block,
as in [GET /api/live-audio/status](#get-apilive-audiostatus). While `/auto` has a
client, the optional `autoRoute` is `{ active, protocol?, reason? }` (`protocol` only while
`active` is `digital` and the call reports one; `reason`, `squelch-open` or `no-decoder`,
only when set, as on the status).

```json
{
	"type": "live-audio:level",
	"channel": "live-audio",
	"data": {
		"sourceId": "rtl0",
		"channelPowerDbfs": -52.3,
		"noiseFloorDbfs": -61.8,
		"squelchOpen": true,
		"thresholdDbfs": -55.8,
		"autoSquelch": { "state": "open", "evidence": "voice" }
	}
}
```

#### live-audio:transmission

On the `live-audio` channel: one squelch-delimited analog transmission of the
live demodulator, sent once with `state: "open"` and once with
`state: "closed"` (same `transmissionId`, a UUID). Produced while the squelch
detects: auto mode, open mode on csdr (which detects at the auto threshold while all
audio plays; open on the Rust engine does not detect yet and sends none) or manual with
a non-zero threshold. `squelchMode` is the detection mode:
`auto` or `manual` (`noise` from older cores); an `open` squelch reports `auto`, and a
switch between `auto` and `open` does not end the transmission. A tone squelch gate
(`toneSquelch`) and `voiceOnly` do not change these events. Sent whether Activity is enabled or not; when it is
ready, each closed transmission is also stored as an `analog-transmission`
[Activity](#activity) record.

Activity hygiene (a deliberate behaviour change). A weak far signal or noise
flapping across the squelch used to produce one transmission per crossing (hundreds
of 0–1 s Voice rows). The tracker now applies three rules, in every squelch mode, to
everything it publishes (these events, Activity rows and identify's analog evidence
alike); live audio gating and playback are unchanged:

1. Merge: a squelch close ends a segment at `endMs = max(segment start, close − 250 ms
hang)`. A re-open at `t` with `t − endMs ≤ 1500 ms` (`ANALOG_TRANSMISSION_MERGE_GAP_MS`)
   on the same source, modulation, bandwidth, offset, squelch mode and frequency continues
   the same transmission (same id and start; power, tone and audio accumulate). Otherwise,
   or 1.5 s after `endMs`, the transmission is final with `endedAt = endMs`. `stopped`,
   `config`, `retune` and `max-duration` closes are final at once; a stop or config
   change during the gap closes at `endMs` with `closeReason: "squelch"`.
   Different speakers (R2): a resumed segment runs its own tone detector. Once it
   confirms a CTCSS tone or DCS code (the usual 0.75 s of audio) and the transmission
   had confirmed a different one by its last segment end (no tone in common), the held
   transmission is final at its `endMs` with that earlier tone and the segment becomes a
   new transmission (new id) starting at the segment's own start. An untoned or not yet
   confirmed segment, or the same tone, still merges (fades).
2. Minimum duration: a transmission whose summed segment audio (each segment's
   `endMs − start`, gaps not counted) is under 500 ms (`ANALOG_TRANSMISSION_MIN_MS`) is
   not published, so short blips that merge do not qualify through the gaps between
   them. `durationMs` is still the span from the first start to the last `endMs`. The
   continuation opened after a `max-duration` close is exempt (rule 3 still applies).
3. Carrier evidence (`nfm`, `wfm`): one segment of the transmission needs at least 3
   measured 10 ms blocks with FM quieting (`ANALOG_TRANSMISSION_MIN_CARRIER_BLOCKS`);
   blocks of different segments never add up, and blocks while the squelch is closed
   never count. The evidence is the auto-squelch carrier observer, the noise gate's
   quieting at its own threshold in noise mode, or in manual mode a passive quieting
   meter at the default 6 dB that never gates (measured cost per 10 ms block: about
   2 µs at the 25 kHz nfm channel rate, 8 µs at the 293 kHz wfm one, under 0.1 % of
   one core). Without it the transmission is not published. Other modulations skip
   this rule. A pipeline that reports no count when a segment resumes (restart) keeps
   the last known count as that segment's base.

The open event is held back until the transmission qualifies: during the transmission
once the summed audio (the open segment counted up to `now − 250 ms`) reaches 500 ms
and the carrier rule holds, else at finalisation, directly followed by the closed event.
A suppressed transmission sends nothing. Suppressions are counted
(`suppressed(): { short, noCarrier }` on the tracker) and logged at debug. The event
shape is unchanged.

```json
{
	"type": "live-audio:transmission",
	"channel": "live-audio",
	"data": {
		"transmissionId": "5b0c7f0e-2d1a-4c7b-9f43-0d8e6a1b2c3d",
		"sourceId": "rtl0",
		"state": "closed",
		"startedAt": "2026-10-13T14:02:11.250Z",
		"endedAt": "2026-10-13T14:02:14.100Z",
		"durationMs": 2850,
		"frequency": { "hz": 446006250, "tuningTrust": "commanded" },
		"modulation": "nfm",
		"bandwidthHz": 12500,
		"squelchMode": "auto",
		"thresholdDbfs": -40,
		"peakChannelPowerDbfs": -11.2,
		"meanChannelPowerDbfs": -16.4,
		"closeReason": "squelch"
	}
}
```

- `frequency`: the tuned centre of the demodulator's source plus `offsetHz`
  when the transmission opened. `tuningTrust` is the tuning ledger's label of the
  live edge: `commanded` (WaveKit's frames) or `relay` (a relay client's) when the
  centre and the sample rate flushed on the current connection are past the settle
  with no doubt since and the proven centre is the tuner's, else `unverified`
  (declared-only values, a reconnect not yet re-proven). Null when the source has
  no tuner state or its centre is an unconfirmed placeholder.
- `endedAt`: for a `squelch` close, the last above-threshold block (in noise mode
  the last quieted block; the close time minus the squelch hang, 250 ms, never
  before `startedAt`); for every other reason, the close time. Since the 2026-10-16 noise
  tail fix a transmission that the tail used to prolong ends earlier, because noise
  blocks just below the threshold no longer hold the squelch open (see `squelch`
  under [GET /api/live-audio/status](#get-apilive-audiostatus)); start times are
  unchanged.
- `squelchMode` is `manual`, `auto` or `noise`; `noiseQuietingDb` is
  the quieting threshold in effect when the transmission opened, present in
  `noise` mode only. `thresholdDbfs` is the configured `squelch` in noise mode. `endedAt`, `durationMs` and `closeReason` are null
  while open.
- `closeReason`: `squelch` (normal close), `retune` (the event-time frequency
  moved by more than 1 Hz while open), `config` (a reconfigure that restarts
  the pipeline or changes source, modulation, bandwidth, offset or squelch
  mode; a threshold-only, `noiseQuietingDb` or `toneSquelch` change keeps it open), `stopped`, or `max-duration`
  (10 minutes). After `retune` or `max-duration` a new transmission opens at
  once if the squelch is still open.
- `peakChannelPowerDbfs` and `meanChannelPowerDbfs` cover the transmission's
  level samples; null before the first one. Every open is followed by exactly
  one closed event, also on shutdown (since 2026-10-17: only published transmissions send an open).
- `tone`: `{ ctcssHz, dtmf, dcs }`, on closed events only (always all
  three keys from cores since 2026-10-16; `dcs` is absent from older cores; absent on open
  events). `ctcssHz` is one of the 50 standard CTCSS tones
  (67.0–254.1 Hz) heard through the transmission, null when none qualified or
  the transmission was shorter than 750 ms. `dtmf` is the DTMF symbols
  (`0-9`, `*`, `#`, `A-D`) in order, at most 32, each held at least 40 ms
  within the standard twist (−8 to +4 dB); null when none. Detection runs on
  the demodulated audio (decimated to 8 kHz) only while a transmission is
  open; it is always on and has no config key. Tones need a
  demodulated audio rate of at least 8 kHz; below that `tone` is
  `{ ctcssHz: null, dtmf: null, dcs: null }`.
  `dcs` is `{ code, polarity }` or null: `code` is three octal digits of
  the 104-code standard table, `polarity` `normal` or `inverted`. DCS is
  134.4 bit/s sub-audible data in 23-bit Golay(23,12) words; a code is
  reported only after at least 3 consecutive identical valid words and only for
  transmissions with at least 0.75 s of audio, and an ambiguous stream is null
  (the detector never guesses). Polarity is as received through WaveKit's FM
  demodulator. Every code's inverted word is a rotation of exactly one other
  code's word (023N is the same bit stream as 047I, 025N as 244I, 026N as 464I,
  754N as 116I), so the bit stream alone cannot tell a code from its twin:
  receivers whose discriminator polarity differs from WaveKit's see the twin.
  The twin is never sent; derive it, or search either spelling.

#### digital-voice:call

On the `digital-voice` channel: a dsd-fme call started, turned out encrypted, or
ended (`DigitalVoiceCall`). Published when the decoder produces its
`call_start` / `call_end` (same `callId`); a `call_end` held for its recording
lookup reaches Activity and `decoder:output` up to 500 ms later, its call state
never waits.

```json
{
	"type": "digital-voice:call",
	"channel": "digital-voice",
	"data": {
		"decoderId": "dsd-fme",
		"callId": "dsd-fme-mg1x2abc-2",
		"protocol": "dmr",
		"talkgroup": 9,
		"source": 2060945,
		"slot": 1,
		"encrypted": false,
		"active": false,
		"startedAt": "2026-10-09T13:38:38.413Z",
		"endedAt": "2026-10-09T13:38:45.665Z"
	}
}
```

Optional call metadata, present only when dsd-fme reported it:
`colourCode` (DMR, 0–15), `nac` (P25, 1–4 upper-case hex digits),
`algorithmId` (P25, only for an encrypted call or a non-clear algorithm) and
`keyId` (1–8 upper-case hex digits), `ran` (NXDN, 0–63) and `errors`
(`{ crc, fec }` counts). A malformed optional field is dropped and counted; the
call is still published.

`encryptionKnown` (optional): `false` while a call that started on its voice
frames, before its link control said whether it is encrypted, is not known to be
clear: treat it as encrypted. It turns `true` (with `encrypted` set) in an update
once known; absent means known from the start.

#### digital-voice:status

On the `digital-voice` channel: the full `GET /api/digital-voice/status` body,
sent on start/stop, on client connect/disconnect and after every
`digital-voice:call`.

#### Scanner channel

All `scanner` messages pass one limiter: at most `scanner.ws.maxMessagesPerSecond`
(10) in any second, at most one per key per second (per 500 ms for
`scanner:progress`), latest state per key wins,
and the latest state of every key is always delivered eventually. After a
reconnect, refetch over REST (`GET /api/scanner/jobs`, `/discoveries`); missed
messages are not replayed.

#### scanner:job

The full `ScanJob` (the `GET /api/scanner/jobs/:id` body) on create, on every
state change and after every edit.

```json
{
	"type": "scanner:job",
	"channel": "scanner",
	"data": {
		"id": "j_01JA2T6Q4M3XZ8R6V5W2NKD7QH",
		"state": "paused",
		"reason": "preempted-operator"
	}
}
```

#### scanner:progress

`{jobId, state, sweepIndex, hopIndex, hopCount, centerHz, holdingOn?, coverage, probes, hits?, newDiscoveries?}`;
`probes` is a count (the probe list is in the job detail, `progress.probes[]`).
`hits` and `newDiscoveries` are the job's hit totals since it started.
Up to 2 Hz per job (at most one per 500 ms); progress changes on every hop
tune and sweep end, and at least once a second while the job runs. It still
counts toward the channel's global budget.

```json
{
	"type": "scanner:progress",
	"channel": "scanner",
	"data": {
		"jobId": "j_01JA2T6Q4M3XZ8R6V5W2NKD7QH",
		"state": "running",
		"sweepIndex": 3,
		"hopIndex": 18,
		"hopCount": 44,
		"centerHz": 428400000,
		"coverage": 0.94,
		"probes": 0
	}
}
```

#### scanner:discovery

`{change: "created" | "updated" | "upgraded" | "merged" | "deleted", discovery, jobHits?}`,
coalesced to at most 1/s per discovery (the latest change wins). `jobHits`
is present when a job's observation caused the change: one `ScanJobHit`
per such job that tracks the discovery.

`merged` carries `mergedIds`, the absorbed discovery ids (sorted, at most 64);
drop those ids from any local list. A `deleted` may carry `mergedIds` too, when a
merge into the deleted survivor was coalesced into the same event: drop the
survivor and those ids. When an update replaces a pending `merged` before it is
sent, the event stays `merged` and keeps the union of the absorbed ids.
`mergedTruncated: true` means `mergedIds` was cut at 64: refetch the survivor
(unless the change is `deleted`) and the discovery list.

Current cores add `revision` and `storeEpoch`; see
[Discovery revisions](#discovery-revisions).

#### scanner:discoveries-resync

`{reason: "consolidation", groups}`. Sent instead of one `merged` event per group
when consolidation at startup plans more than 256 groups. `groups` counts the groups
actually applied, so it can be 256 or fewer. Refetch the discovery list.

#### scanner:activity

`{sourceId, observationId, discoveryId?, jobIds, frequencyHz, active, peakDbfs, hypothesis?: {protocol, score}}`
when a transmission starts or ends. Activity is shed first under load (newest wins).

#### scanner:identify

One stream per identify target (`all: true` sends one per surfaced emission, with
`targetHz` its centre): `{jobId, targetHz, state, trials, result?, verdict?}`. Coalesced to at
most 1/s per (job, target); the latest state is always delivered.

- `state`: `waiting-for-signal` → `trying` → `identified` | `candidate` | `unidentified`.
- `trials[]`: `{protocol, decoder, mode, transport, outcome, reason?, budget?}`. Outcomes:
  `pending`, `running`, `decoded`, `no-sync`, `crc-errors`, `timeout`,
  `skipped-budget` (with `reason`, when the core knows it: `slot-busy`, another
  identify or probe held the probe slot; `cpu-budget`, no CPU budget left;
  `slot-still-freeing`, a probe on its transport was still stopping; a
  `cpu-budget` trial also carries `budget`, what held the shared budget:
  `{budgetCores, enginesCores, probesCores, recordingsCores}`; the verdict
  stays `could-not-test` / `budget`), `unsupported` (with `reason`: `no-decoder`,
  `needs-channelizer`, `unsupported-format`, `no-ambient-decoder`,
  `decoder-unavailable`, `no-live-audio`, `adsb-window`: a protocol the request
  names in `protocols` inside the ADS-B window, where only readsb is eligible;
  `mode` and `transport` null),
  `not-needed` (an earlier trial decoded and `exhaustive` is false, or a
  `live-audio` trial was unnecessary), `cancelled` and `heard` (an analog trial
  heard a transmission without decoding a CTCSS tone or DCS code). `transport` is
  `offset`, `channel`, `ambient` (since 2026-10-16 for an already-running AIS,
  ACARS, VDL2 or LoRa decoder, since 2026-10-17 for `live-audio`, and also for
  private live `analog-demod` trials) or `replay` (a trial on captured IQ).
  See [POST /api/scanner/identify](#post-apiscanneridentify).
- `result`: see `POST /api/scanner/identify`, including `artefact?`,
  `ended?: "window-moved"`, and `analog?` and `decodersUnavailable?`.
- `verdict`: on a final target only; see `POST /api/scanner/identify`.

If `all: true` finds nothing within `timeoutMs`, no `scanner:identify` is sent;
the job completes with `identify.targets: []` (`scanner:job`).

```json
{
	"type": "scanner:identify",
	"channel": "scanner",
	"data": {
		"jobId": "j_01JA2TB0Q7ZPM1V8C4X2N6R3TY",
		"targetHz": 446056250,
		"state": "identified",
		"trials": [
			{
				"protocol": "dmr",
				"decoder": "dsd-fme",
				"mode": "auto",
				"transport": "offset",
				"outcome": "decoded"
			},
			{
				"protocol": "pocsag",
				"decoder": "multimon-ng",
				"mode": "multimon-ng",
				"transport": "offset",
				"outcome": "not-needed"
			}
		],
		"result": {
			"protocol": "dmr",
			"confidence": "decoded",
			"identity": { "kind": "dmr-cc", "value": "1" },
			"metadata": {
				"talkgroups": ["9"],
				"sources": ["2060945"],
				"slots": [1],
				"callsigns": [],
				"capcodes": [],
				"ismModels": []
			},
			"discoveryId": "d_01JA2T7B9S0KQ4M3XZ8R6V5W2N",
			"measurements": {
				"source": "track",
				"centreHz": 446055970,
				"obwHz": 9800,
				"peakDbfs": -38.5,
				"snrDb": 51.5,
				"floorDbfs": -92.5,
				"dutyCycle": 0.5,
				"class": "tdma-ms"
			}
		}
	}
}
```

#### scanner:status

The `GET /api/scanner` body on change, at most 1/s (a settings
PATCH always sends one).

#### Spectrum channel

The `spectrum` channel is opt-in per client (see [Subscribe](#subscribe)). Its
messages go only to the clients whose selection they match, bypass the scanner
limiter and do not count toward `ws.maxMessagesPerSecond`.

#### spectrum:profile

Sent to one client only: the ack to a `spectrum` subscribe, or a notice after a
permanent source removal (`DELETE /api/sources/:id`) or a default-profile change
that remapped the client.

```json
{
	"type": "spectrum:profile",
	"channel": "spectrum",
	"data": {
		"selection": "source",
		"sourceId": "rtl",
		"profile": { "key": "25:2048", "hz": 25, "bins": 2048 },
		"effectiveHz": 20,
		"outcome": "exact",
		"adjusted": []
	}
}
```

- `selection`: `none` (no frames), `default` (the default profile on every
  eligible source) or `source`.
- `outcome`: `default` (no options), `exact`, `nearest` (see `adjusted`:
  `hz`, `bins`, `profile-limit`, and with the newer options `averaging` and
  `backfillMs` when the requested value was rounded, clamped or, for
  `averaging`, mapped to another profile), `rejected` (the previous selection is kept;
  `code` and `message` say why) or `removed` (notice: `removedSourceId` was
  removed; a source selection becomes `selection: "none"`).
- `code`: `SPECTRUM_OPTIONS_INVALID`, `SPECTRUM_SOURCE_NOT_FOUND`,
  `SPECTRUM_SOURCE_NOT_IQ`, `SPECTRUM_SOURCE_REMOVED`, `SPECTRUM_ENGINE_ERROR`.
- Limits: the server serves the nearest admissible profile and never rejects a
  request for its size. Above `scanner.ws.spectrumMaxProfiles` (4 distinct
  non-default profiles over all sources; config-only, 1–16) a request maps to an
  active profile on that source (preferring one not larger than the request) or
  to the default. An averaged request maps to the nearest profile with the same
  averaging, otherwise to averaging off (the default always qualifies).
- Profile key: `<hz>:<bins>` with averaging off (unchanged), `<hz>:<bins>:a<n>`
  with averaging n > 1. `profile.averaging` is present only when n > 1.
- `backfillFrames`: on a committed `source` ack whose `backfillMs` is above 0,
  the number of backfill frames that follow (0 when nothing of the current
  stream and epoch is buffered). Absent otherwise.
- Reset the client's waterfalls on every `spectrum:profile`, except that an
  `outcome: "removed"` notice with `selection: "default"` drops only
  `removedSourceId`'s waterfall. A reconnect changes nothing; a source re-added
  with the same id is picked up by default subscribers on their next subscribe.

#### spectrum:frame

One frame per source and profile:

```json
{
	"type": "spectrum:frame",
	"channel": "spectrum",
	"data": {
		"sourceId": "rtl",
		"profile": "10:512",
		"epoch": 12,
		"tuningTrust": "commanded",
		"centerHz": 446000000,
		"sampleRateHz": 2048000,
		"binHz": 4000,
		"nativeBinHz": 1000,
		"startHz": 445180800,
		"binCount": 410,
		"bins": "AAECAwQF…",
		"binEncoding": "u8-halfdb-127.5",
		"floorDbfs": -92.5,
		"thresholdDb": 9.2,
		"tracks": [
			{
				"startHz": 446051000,
				"endHz": 446061000,
				"flags": {
					"burst": false,
					"iqImage": false,
					"edge": false,
					"spur": false
				},
				"trackId": "mgv3k2a1-1f",
				"snrDb": 41.5,
				"peakDbfs": -38.5,
				"blocks": 37,
				"ageMs": 1850,
				"surfaced": true,
				"scanner": {
					"discoveryId": "d_01JA2T7B9S0KQ4M3XZ8R6V5W2N",
					"protocol": "dmr",
					"confidence": "decoded"
				}
			}
		],
		"masks": {
			"dcHz": 446000000,
			"dcGuardHz": 1500,
			"spurRanges": [{ "startHz": 446249500, "endHz": 446250500 }]
		},
		"at": "2026-10-10T14:02:15.050Z"
	}
}
```

- `tracks[]` (`SpectrumFrameTrack`, at most 256 per frame): the segments of the
  frame's newest block summary, `{startHz, endHz, flags}`. Since the 2026-10-18 core a segment the
  tracker associated with an open track also carries that track's fields, all taken
  from the same block (no look-ahead; backfill and averaged frames carry the values
  recorded with their block). A segment without a track carries none of them. All
  are optional; older cores omit them.
  - `trackId`: the tracker id without its `<sourceId>-` prefix (at most 30
    characters). Key tracks by **(`sourceId`, `trackId`)**: two sources can show
    the same suffix. The full tracker id is `` `${sourceId}-${trackId}` `` (the form
    `ScanJobProbe.trackId` carries). It is stable for the emission's life, burst gaps
    within the tracker's hang included, and survives the tracker's 120 s
    maximum-duration rollover (the frame keeps the chain's first id; an epoch change
    gives a new id). Ids are never reused.
  - `snrDb`: the lifetime mean over the track's chain so far (mean band power over
    mean floor power, against the core's floor), rounded to 0.5 dB; not this block's
    value. `peakDbfs`: the lifetime maximum block peak so far, rounded to 0.5 dB.
    Both continue across the rollover.
  - `blocks`: on-blocks so far; `ageMs`: since the chain started, from sample
    counts. Both keep growing across the rollover and saturate at 9 999 999 blocks
    and 99 999 999 ms (about 27.8 h). First seen ≈ `at` − `ageMs`.
  - `surfaced`: the display surfacing rule evaluated for this block: false when the
    track is a spur or an image, or this block's segment is flagged `iqImage`; a
    burst track at threshold + 3 dB, otherwise at least
    `detection.minSurfaceBlocks` blocks. It is not sticky: it is recomputed every
    block, so a surfaced track can read false in a frame where its segment is an
    image. It survives the rollover.
  - `flags.spur`: the track lies wholly on a spur line (never surfaced, never
    probed).
  - `scanner`: `{discoveryId, protocol, confidence}` when the scanner holds a live
    observation of this track on the same source with a discovery, looked up when
    the frame is sent. It is absent for about 1 s after each rollover, until the
    scanner's new observation gets its discovery.
  - Size: a track grows by at most 260 bytes of JSON
    (`SPECTRUM_FRAME_TRACK_MAX_EXTRA_BYTES`): typically about 105 B without and
    217 B with `scanner`, so a 64-track frame is up to about 16.6 KB larger. Tracks
    per frame, the cadence and every other field are unchanged.

- `profile` is the key `<hz>:<bins>` (the default profile or the client's),
  `<hz>:<bins>:a<n>` for an averaged profile.
- `bins`: base64 of a `Uint8Array`, `u8-halfdb-127.5` encoding: byte `v` is
  `dBFS = v / 2 − 127.5` (0.5 dB steps), max-hold over the frame interval;
  bin `i` is centred at `startHz + (i + 0.5) × binHz`.
- `binCount ≤ bins`, never upsampled; `binHz` is the true width and
  `nativeBinHz` is `fs / fftSize` (`binHz / nativeBinHz` is the max-hold
  factor). The engine summary budget (`min(scanner.ws.spectrumSummaryBins,
host bins cap)`, 2048 by default) caps the detail.
- Cadence: one frame per `ceil(blockHz / hz)` block summaries, with
  `blockHz = 1000 / integrationMs` (20 at the default): 25 Hz gives 20 Hz, 10 or
  15 Hz gives 10 Hz. `effectiveHz` is that cadence while blocks flow and an
  upper bound across sweep settles and gaps.
- The max-hold restarts when the epoch changes, so a frame never mixes two
  centres. `tuningTrust: "unverified"` means the frequency axis may be wrong
  (grey it out). From the 2026-10-17 core the label follows the same strict rule as receptions:
  `commanded` (internal control) or `relay` (external control) only when both the
  centre and the sample rate were written by WaveKit or seen in an accepted relay
  command on the current connection. A value only declared by the configuration or
  the source caps, a failed reconnect replay or a `reconnectPolicy: reset`
  reconnect gives `unverified`. One retune is one epoch, centred on the commanded
  frequency. After an operator (non-scanner) retune the display settles for 150 ms
  (blocks still at the old centre are discarded for at most 150 ms) instead of
  `scanner.sweep.settleMs.network`, and frames published before the network settle
  (1000 ms by default) has elapsed since the command are `unverified`. Scanner
  hops keep their own settle and take the same strict rule: a hop also commands
  the sample rate when it is only declared or was not written on the current
  connection (the job's rate, else the declared one), so a normal sweep stays
  `commanded`; an unknown rate without a job rate leaves the hop `unverified`.
  `masks` are RF ranges: the DC spike (`dcHz ± dcGuardHz`) and
  every masked spur line.
- `snapshot: true` marks the current-state frame sent right after an ack (the
  latest block of the current epoch at the client's profile; none while a
  retune settles). It is not a replay.
- `backfill: true` marks a replayed frame (only after an ack that asked for
  `backfillMs`). Order: `spectrum:profile`, the backfill frames oldest first,
  then the snapshot, then live frames. A backfill frame has no `snapshot`; its
  `at` is the arrival time of the newest block summary in it. Frames are
  newest-aligned runs of `summariesPerFrame` from the current stream and epoch
  only; a partial oldest run is dropped and the snapshot's summary is not
  replayed. At most 64 frames and 512 KiB of summed message JSON, and never
  more than the client's free outbound queue room (1 MiB, 256 messages) less a
  margin, so a re-subscribe on a slow socket gets fewer or no backfill frames
  and backfill never causes a disconnect the ack and snapshot alone would not;
  the oldest are dropped first and `backfillFrames` counts the frames actually
  sent. A client already at the queue caps can still be disconnected by the
  ack or snapshot, as before the 2026-10-13 core.
- Client rules: never merge or accumulate rows across a change of `sourceId`,
  epoch, `profile`, `binHz` or `startHz`; each row carries its own axis. Compare
  epochs for equality only (they restart with the engine).

#### Bandplans channel

The `bandplans` channel is mounted in legacy and protected modes under the normal
socket admission. Notices carry only the store token, never band-plan state:
clients refetch `GET /api/bandplans` (or the resolved view) and ignore an older
revision of the same `storeId`.

#### bandplans:changed

Sent to a client right after it subscribes, with the current token (nothing while
the store is unavailable), and to every subscriber after each write that changed
the store. No-op and rejected writes send nothing. `storeId` is `null` only for the
never-persisted legacy store. If the notice cannot be sent, the channel's clients
are disconnected so they reconnect and refetch; the write itself still succeeds.

```json
{
	"type": "bandplans:changed",
	"channel": "bandplans",
	"data": { "storeId": "6f1c2a7e-4b1d-4c3e-9a51-2d8f0b7c9e14", "revision": 4 }
}
```

#### Vessels channel

AIS vessel current state from the `ais` decoders, mirroring the tracker
behind [Vessels](#vessels). Not replayed: refetch `GET /api/vessels` after a
reconnect.

- `vessel:new` — `VesselState`, the first report of an MMSI
- `vessel:update` — `VesselState` after a merged report, throttled (below)
- `vessel:lost` — `{ mmsi, vessel }` when a vessel expires (15 minutes
  unheard) or is evicted at the 5,000-vessel cap
- `vessel:stats` — `VesselTrackerStats`, every 5 s

```json
{
	"type": "vessel:update",
	"channel": "vessels",
	"data": {
		"mmsi": "244660000",
		"vesselClass": "A",
		"name": "EVER GIVEN",
		"position": { "lat": 51.9, "lon": 4.1, "at": "2026-10-13T14:02:15.000Z" },
		"sog": 11.2,
		"cog": 254.1,
		"lastSeen": "2026-10-13T14:02:15.000Z"
	}
}
```

Entity updates are throttled: per entity at most one `vessel:update`
per 2 s. The first update after a quiet window is sent at once; later ones in
the window are coalesced and the latest is sent when the window ends. An
identity change (`name`, `callsign`, `navStatus`, `shipType` or
`destination`) is sent at once. A pending update is dropped when the entity is
lost, so `vessel:lost` is never followed by an older update. `vessel:new`,
`vessel:lost` and `vessel:stats` are never throttled. The `aprs` and `mesh`
channels follow the same rule.

#### APRS channel

APRS current state, mirroring the tracker behind [APRS](#aprs). Not replayed:
refetch `GET /api/aprs/stations` after a reconnect. Digipeated copies send
nothing.

- `aprs:new` — `AprsStation`, the first packet of an entity
- `aprs:update` — `AprsStation` after a unique packet, throttled as on the
  [Vessels channel](#vessels-channel) (identity: `kind`, `symbol`, `comment`,
  `status`, `killed`)
- `aprs:lost` — `{ key, station }` when an entity expires (2 hours unheard),
  is evicted at the 2,000 cap, or is killed (`station.killed: true`)
- `aprs:stats` — `AprsTrackerStats`, every 5 s

#### Mesh channel

Meshtastic node current state, mirroring the tracker behind [Mesh](#mesh).
Not replayed: refetch `GET /api/mesh/nodes` after a reconnect. Flood copies
send nothing.

- `mesh:new` — `MeshNode`, the first packet from a node
- `mesh:update` — `MeshNode` after a unique packet, throttled as on the
  [Vessels channel](#vessels-channel) (identity: `longName`, `shortName`,
  `role`, `hwModel`)
- `mesh:lost` — `{ nodeId, node }` when a node expires (4 hours unheard) or
  is evicted at the 1,000-node cap
- `mesh:stats` — `MeshTrackerStats`, every 5 s

```json
{
	"type": "mesh:update",
	"channel": "mesh",
	"data": {
		"nodeId": "!a1b2c3d4",
		"key": "node:!a1b2c3d4",
		"longName": "Hilltop relay",
		"shortName": "HTR",
		"position": {
			"lat": 48.85,
			"lon": 2.35,
			"altitudeM": 120,
			"at": "2026-10-13T14:02:15.000Z"
		},
		"snrDb": 6.5,
		"hopsAway": 1,
		"packetCount": 42,
		"lastSeen": "2026-10-13T14:02:15.000Z"
	}
}
```

#### subscribed

Confirmation of subscription.

```json
{
	"type": "subscribed",
	"data": {
		"channels": ["decoders", "sources", "metrics", "health", "fanout"]
	}
}
```

#### error

```json
{
	"type": "error",
	"data": {
		"message": "Invalid channel: foo"
	}
}
```

## Audio Streaming

Decoded audio is available via TCP on port 8080.

### Format

- **Encoding**: S16LE (16-bit signed, little-endian)
- **Sample Rate**: 48000 Hz
- **Channels**: 1 (mono)

### Playback Examples

```bash
# Using sox
nc localhost 8080 | play -t raw -r 48000 -e signed -b 16 -c 1 -

# Using ffplay
nc localhost 8080 | ffplay -f s16le -ar 48000 -ac 1 -nodisp -

# Using VLC
nc localhost 8080 | vlc --demux=rawaud --rawaud-channels=1 --rawaud-samplerate=48000 -

# Record to file
nc localhost 8080 | sox -t raw -r 48000 -e signed -b 16 -c 1 - output.wav
```

## Error Responses

All error responses use a flat body: `error` (an error name), `code`,
`message` and, when there is more to say, `details`. The HTTP status carries
the status code.

```json
{
	"error": "NotFound",
	"code": "DECODER_NOT_FOUND",
	"message": "Decoder with id 'foo' not found"
}
```

```json
{
	"error": "ScannerApiError",
	"code": "SCANNER_TAKEOVER_REQUIRED",
	"message": "This sweep disturbs other consumers; resend with takeover",
	"details": { "impact": { "liveAudioClients": 1 } }
}
```

### Validation errors

Every 400 for a malformed request names the failing field(s) and what each
accepts, in `fields`, and repeats them in `message`. The text comes from the
route's own schema: a 400 never repeats a submitted value, an unknown key you
sent, or a parser message (so it reads the same with access configured).
Routes with their own error code (`INVALID_START_REQUEST`,
`INVALID_BAND_OVERRIDE`, `EFFICIENCY_BUDGET_INVALID`, `RECORDINGS_QUERY_INVALID`,
`BANDPLANS_INVALID`, `ACTIVITY_QUERY_INVALID`, `DECODER_OPTIONS_INVALID`, …) keep
it and add `fields`.

```json
{
	"error": "ValidationError",
	"code": "VALIDATION_ERROR",
	"message": "Invalid request body: type: one of \"sdrpp-network\" | \"rtl_tcp\" | \"recording\"",
	"fields": [
		{
			"field": "type",
			"expected": "one of \"sdrpp-network\" | \"rtl_tcp\" | \"recording\""
		}
	]
}
```

- `field` is a schema path (`entries.0.gain`; `*` stands for a key you
  chose), or the request part (`body`, `query`) when the whole part is wrong:
  not an object, malformed JSON, or an unknown key (`expected` then lists the
  accepted fields).
- At most 8 fields are named.
- A value the field's type allows but a further rule refuses (a reserved
  `delivery`, a `gainDb` with `gainMode: "agc"`, overlapping band gain
  entries) gets that rule in fixed words after the type, for example
  `squelchMode`: `one of "manual" | "auto" | "noise"; "noise" needs modulation
"nfm" or "wfm"`. A rule without its own wording reads `a further rule of this
  field refused the value sent`.
- Scanner job refusals keep their codes: `SCANNER_PLAN_INVALID` and
  `SCANNER_MONITOR_UNAVAILABLE` add `fields`, and each plan issue in
  `details.issues` has the fixed message of its `code` (see the job example).
- Tuner routes keep their message wording (`Invalid request body at gain;
expected {...}`); their `fields` carry the unit, for example `gain`:
  `integer, gain in tenths of a dB (0-500, ...)`, naming the deprecated alias
  `tenthsDb`.
- `PATCH /api/station` keeps `fields` as the list of station field names its
  form marks; its `message` states what each accepts.
- The regional registry and receiver-capabilities routes keep their fixed
  bodies, and access routes answer `{ "code" }` only.

### Error Codes

| Code                       | HTTP Status | Description                                                                                                   |
| -------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------- |
| `DECODER_NOT_FOUND`        | 404         | Decoder ID doesn't exist                                                                                      |
| `SOURCE_NOT_FOUND`         | 404         | Source ID doesn't exist                                                                                       |
| `DECODER_ALREADY_RUNNING`  | 409         | Decoder is already running                                                                                    |
| `DECODER_NOT_RUNNING`      | 409         | Decoder is not running                                                                                        |
| `INVALID_CONFIG`           | 400         | Invalid configuration provided                                                                                |
| `SOURCE_CONNECTION_ERROR`  | 503         | Cannot connect to source                                                                                      |
| `INTERNAL_ERROR`           | 500         | Internal server error                                                                                         |
| Activity codes             |             | See [Activity](#activity)                                                                                     |
| `DECODER_OWNED_BY_SCANNER` | 409         | start/stop/restart or band edit on a scanner probe (`owner: "scanner"`)                                       |
| `SOURCE_HELD_BY_SCANNER`   | 409         | start/restart of a decoder whose source a scanner sweep holds (`tuner-scanning`)                              |
| `SOURCE_PAUSED`            | 409 / 503   | 409: new scanner job, identify request or job resume on a source whose feed is paused; 503: IQ snapshot on it |
| `SOURCE_RESUME_FAILED`     | 503         | `POST /api/sources/:id/resume` could not reach the receiver (feed `error`; retry)                             |
| `SOURCE_FEED_UNSUPPORTED`  | 409         | pause or resume of a recording source                                                                         |

### Scanner and spectrum codes

Scanner and spectrum routes answer with the flat body
`{ "error": "<name>", "code": "<CODE>", "message": "…", "details"?: {…} }`.

| Code                            | HTTP | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VALIDATION_ERROR`              | 400  | Request schema (body, params or query, e.g. occupancy query bounds), or a settings PATCH value out of bounds / unknown key                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `SCANNER_PLAN_INVALID`          | 400  | The job preview has errors; `fields`, `details.issues` (fixed messages)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `SCANNER_MONITOR_UNAVAILABLE`   | 400  | `kind: "monitor"` (listen-scan needs the channelizer); `fields`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `SCANNER_SETTINGS_INVALID`      | 400  | A settings patch that does not merge; `fields` names each failing field                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `SCANNER_IDENTIFY_VIA_JOBS`     | 400  | `kind: "identify"` on `POST /api/scanner/jobs`; use `/api/scanner/identify`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `SPECTRUM_RANGE_INVALID`        | 400  | Occupancy query: `endHz` not above `startHz`, or the span above 2 GHz                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `SCANNER_NOT_FOUND`             | 404  | Route level: the job, discovery, recording, evidence or capture in the path does not exist                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `SCANNER_JOB_NOT_FOUND`         | 404  | Service level: an action on a missing job                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `SCANNER_DISCOVERY_NOT_FOUND`   | 404  | Service level: an action on a missing discovery (observations, PATCH, listen)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `SPECTRUM_SOURCE_NOT_FOUND`     | 404  | Occupancy query: no history for the source                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `SCANNER_TAKEOVER_REQUIRED`     | 409  | The sweep (or the resume of a paused sweep without the lease: `paused(operator)`, `paused(resumed-without-retune)` or `paused(resume-blocked)`) disturbs other consumers; `details.impact`, and on a resume `message` names them; resend with `takeover: true`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `SCANNER_SOURCE_BUSY`           | 409  | The tuner is not available; the detail is in `message` (a relay client controls the tuner, "holder is starting", "releasing", "recovery pending", lease held by another job). `details.reason`: `"releasing"` (the previous lease is still restoring), `"recovery-pending"` (a crash or outage recovery waits for the source's data), `"holder-starting"` (the holder is still starting), `"relay"` (a relay client controls the tuner) or `"held"` (another scanner job holds the lease, or waits for it with a better claim). The first three clear by themselves within seconds; retry. `relay` and `held` last until the relay or the holder lets go. `details.holderJobId` when a job holds the source; `details.waiter` when a better-placed job waits; `details.issues` when the preview found it |
| `SCANNER_SOURCE_DOWN`           | 409  | `resume` while the source sends no data. A job in `paused(source-down)` continues by itself when data returns; any other paused job keeps its reason, and `message` says whether it resumes by itself then or needs another resume; `details.reason`: `"source-down"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `SCANNER_NO_TUNER_CONTROL`      | 409  | The source has no rtl_tcp tuner control (sweep)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `SCANNER_JOB_TERMINAL`          | 409  | Edit or action on an ended job                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `SCANNER_JOB_NOT_TERMINAL`      | 409  | `DELETE` of a job that has not ended                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `SCANNER_INVALID_TRANSITION`    | 409  | The lifecycle action does not apply to the current state                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `SCANNER_DISCOVERY_LOCKED_OUT`  | 409  | `listen` on a locked-out discovery                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `OUT_OF_WINDOW`                 | 409  | `listen` or `identify` outside the tuned window; identify adds `details.window {startHz, endHz}`; listen adds `details` with `liveSourceId`/`sourceId`, `offsetHz`/`usableHalfSpanHz` or `offsetHz` (see listen)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `LIVE_AUDIO_UNAVAILABLE`        | 409  | `listen` without live audio                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `SCANNER_IDENTIFY_BUSY`         | 409  | 8 identify jobs are alive on the source; `details.next` names them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `SCANNER_IDENTIFY_NOT_PAUSABLE` | 409  | `pause` / `resume` on an identify job                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `SCANNER_IDENTIFY_NOT_EDITABLE` | 409  | `PATCH` on an identify job                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `SCANNER_SETTINGS_WRITE_FAILED` | 500  | `settings.json` could not be written; nothing changed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `SCANNER_DISABLED`              | 503  | Job or identify creation with `scanner.enabled: false`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `SCANNER_STATE_UNAVAILABLE`     | 503  | The persisted jobs and settings could not be read at boot; sweeps, sweep resumes and settings changes are refused for this run                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

`spectrum:profile` codes (WS only): `SPECTRUM_OPTIONS_INVALID`,
`SPECTRUM_SOURCE_NOT_FOUND`, `SPECTRUM_SOURCE_NOT_IQ`, `SPECTRUM_SOURCE_REMOVED`,
`SPECTRUM_ENGINE_ERROR`.

## Rate Limiting

The API does not currently implement rate limiting. For production deployments, consider placing a reverse proxy (nginx, Caddy) in front of WaveKit.

## CORS

In default (legacy) mode the core checks `Host` and `Origin` before running
a REST handler, opening `/ws` or serving either HTTP audio port. A refusal
returns 403, including for simple requests and preflights.

- `Host` may be an IP address, a single name such as `localhost` or `wavekit-api`,
  a name ending in `.local`, `.home.arpa` or `.internal`, or a host listed via
  `api.cors.origins`. A valid port does not affect the host check.
- Pages on the request hostname can use any port, including the web app's own
  port. Loopback names and addresses (`localhost`, `127.0.0.0/8`, `[::1]`) can
  also reach each other. For a page on a different host, add its exact origin.
- The CLI, scripts, health checks, download links and media players can omit
  `Origin`. An explicit `Origin: null` is refused. Responses vary by `Origin`
  and echo only an accepted origin. REST exposes `Retry-After` and the discovery
  store epoch and revision headers.

The list defaults to `[]`. Use lowercase, canonical HTTP or HTTPS origins
without a path, trailing slash, default port or wildcard. For example, to let
a separate dashboard reach the API by IP, and to accept `radio.example.org`
as a request host, use

```yaml
api:
  cors:
    origins: ["https://dashboard.example.org:8443", "https://radio.example.org"]
```

Set `WAVEKIT_API__CORS__ORIGINS='["https://dashboard.example.org:8443"]'`
to replace the list, or `WAVEKIT_API__CORS__ORIGINS__0` to replace an existing
first YAML entry. Restart the core after changing the list. Only add hosts
you trust on all ports. A proxy should preserve the original Host and Origin.

These checks do not authenticate clients. Raw TCP audio has no HTTP headers
and remains outside this rule. [Protected mode](#protected-runtime-opt-in)
uses its own authority and origin lists and ignores this list.

## Signal evidence and receiver settings

### Scanner evidence and activity

The existing scanner REST responses and `scanner:discovery` events carry optional
`Discovery.proof` and `evidenceLevel` (`proven` for valid proofs, including carrier proofs;
`weak` for dsd-fme sync-only and TG/SRC-verified CC-unknown proofs).
Each observation also has its own optional `proof`. `ScannerProof` contains `kind`
(`decoded`, `analog-tone`, `analog-voice`, `digital-undecoded`, `carrier-only`),
`protocol`, `transport` (`live`, `replay`, `ambient`), `at`, `observationId`, optional
`identity`, `talkgroup`, `tone { ctcssHz, dcs }` and `voice`, plus `tried`,
`unavailable`, `encrypted` and `summary`. The summary is fixed English, at most
160 characters; `tried` holds at most 16 unique protocols in trial order.
`DecodeEvidence.transport?: "live" | "replay"` is additive and persisted.
`DecodeEvidence.contentVerified?: boolean` records explicit checked-content
provenance; absent/false cannot establish a dsd-fme identity on restore.
`DecodeEvidence.unverifiedCc?: number` and `ScannerProof.unverifiedCc?: number`
carry a DMR sync-only color-code hint (integer 0–15), never an identity.
Sync-only proofs are labelled DMR-like sync, not decoded, and remain weak.
`ScannerProof.tgSrcVerified?: boolean` marks checked DMR voice TG/SRC with
unknown CC: summary `DMR voice, TG/SRC verified, CC unknown`, web tag `DMR`.
It stays `digital-undecoded`/weak until a CC identity is accepted.
A `scanner:discovery` merge carries optional `mergedIds`, the absorbed discovery ids
(see [scanner:discovery](#scannerdiscovery) for `mergedTruncated` and `deleted`).

`GET /api/scanner/discoveries` accepts `evidence=proven|weak|all` (absent means
`all`), and `nearHz` with optional `toleranceHz` (default 6 250 Hz, inclusive,
maximum 1 MHz). `nearHz` must be positive and at most 100 GHz; tolerance is
nonnegative and requires `nearHz`. Results sort by distance, then id, with the
existing pagination. Both numbers must be finite. Non-finite values return 400
`VALIDATION_ERROR` with `message: "Invalid query parameter: nearHz must be a finite number"`
or `"Invalid query parameter: toleranceHz must be a finite number"`; multiple
problems are joined with `; `. A tolerance without a centre is invalid.

#### Receiver spurs

Records the scanner judged to be receiver spurs (a steady narrow line at one
offset from the tuned centre, seen from at least 3 tuned centres; see
[admission rules](engineering/scanner-rules.md#admission)) carry `receiverSpur: { offsetHz, sampleRateHz,
centres, lastAtMs }` and are left out of `GET /api/scanner/discoveries` unless
`includeReceiverSpurs=true` (boolean). They are never deleted for it, and
`GET /api/scanner/discoveries/:id` still returns them with the field. A record
that ever had a proof, decode, identity, recording or operator mark (even one
later removed) is never flagged and loses the flag when it gains one; a flag
also lifts when its offset expires or is revoked. Flagged records are left out
of a job's discovery counts. `scanner:discovery` WebSocket messages still carry
flagged records (with the field and its removal), so a client that filters a
list like this route hides them unless it asked for them; every flag set or
lifted, including a lift found on a read, is published that way. The flag is
saved with the record: after a restart (or a store restore) it stays set, and
holds if the scanner learns the same offset (same source and sample rate) again
within 10 min; otherwise it lifts then, published like any change. After a
restart `lastAtMs` is the time the flag was set until a new sighting refreshes
it. A record shown to be more than a spur once (as above) is saved as such and
never flagged again, across restarts. Older cores never set the field.

A record suspected to be a receiver spur whose suspicion is not verified now
carries `possibleSpur: { reason }`, computed on read and never stored. Today
the only reason is `restored`: a saved `receiverSpur` flag after a restart whose
offset has not been learned again (the record is still hidden as above). The
field goes once the offset is learned again, published as a discovery update,
and with the flag when it lifts. Clients say "possible spur (unverified)", not
"spur", and not a clean signal. Older cores never set the field.

#### Wait for a signal

`POST /api/scanner/identify` accepts `waitUntilSignal: true` and optional `waitMs`
(integer 1 000–600 000, default 300 000; requires `waitUntilSignal: true`). It waits
for a gated transmission, including one already on air, then counts `timeoutMs`
from that transmission's start. If none arrives, the result is `unidentified`
with `ended: "no-signal"`, cancelled trials and no verdict or miss.

#### Sweep progress

Sweep job progress optionally includes `hops`, an array in plan order with
`hopIndex`, `visits`, `timeMs`, `holdMs` and nullable `lastVisitAgeMs`.
These are totals of the job's current scheduler, including the current visit (a core restart resets them, and `hops` is absent until the engine reopens);
an unvisited hop has a null age. Time includes the entire visit, not just
qualified listening. Totals freeze while paused or ended; the last-visit age
continues to increase. Resuming excludes paused time. A replan maps old totals
once to the first matching new hop; duplicate mapped hops start at zero.
This field is included only in job DTOs, absent from `scanner:progress` events
and absent without a sweep scheduler.

`ScanJobProgress` and `scanner:progress` add optional `phase`, `parked`,
`holding { discoveryId, frequencyHz, trackId }`,
`trial { protocol, decoder, transport, discoveryId }` and `replayQueueDepth`.
Job DTOs of a sweep add `hopSkips { unproven }` once the sweep left a hop without hearing it:
`unproven` counts visits whose hop's tuning never proved (a standing doubt) within 4 × the larger
of the hop's dwell and its settle, and at least 15 s.
Phase precedence is `settling`, `holding`, `trialing` (parked live probe),
`replaying`, `capturing`, then `watching`. Capturing means an open capture;
replaying includes the analog replay trial. Queue depth counts waiting replays.
There are no public `capturing` count or `replaying` object fields: those are
internal activity inputs. While parked, `sweepPeriodMs` is null.

On `spectrum:frame`, tracks add optional `gate: "pending" | "passed"` and
`channelSnrDb` (channel-slot SNR, distinct from per-bin `snrDb`). `below` tracks
are not sent; `surfaced` means the channel gate passed. Older cores omit these fields.

#### Identify trial outcomes

`ScannerIdentifyTrial.decoder` includes `analog-demod`, with `mode: "nfm" | "am"`
and `transport: "ambient"` for live IQ or `"replay"` for captured IQ.
Outcomes include `not-needed` (remaining trial unnecessary),
`skipped-budget` (no CPU admission), `unsupported` (cannot run), `heard` (voice
without decoded tone), `data-like` and `carrier-only`, alongside `pending`,
`running`, `decoded`, `no-sync`, `crc-errors`, `timeout` and `cancelled`.
Missing decoder programs report `unsupported` with `reason: "decoder-unavailable"`,
never a failed synchronization, and appear in `proof.unavailable`.

Scanner proof `unavailable` decoder names share the exported
`SCANNER_PROBE_DECODER_TYPES` list, including replay-only `acarsdec`,
`dumpvdl2` and `lora-meshtastic`. These names may appear in discovery and identify job proofs.
`ScannerProbeDecoderType` includes replay-only `dumpvdl2` and `lora-meshtastic`
(alongside `acarsdec`); their presence in proof or unavailable lists does not
enable live scanner probes.

`scanner.iqCapture.allowLegacy` (default false) is reserved: today IQ capture runs
only in protected access mode, whatever this flag says. It is meant to permit capture
in legacy mode in the future. Capture is on by default in protected mode.
Trial, analog and unavailable evidence is currently
in memory; persisted decode evidence can rebuild decoded proofs after restart.

### Live audio engine and tone

`LiveAudioConfig.engine` and PATCH `/api/live-audio/config` accept `csdr|rust`; absent
means `csdr`. Changing it restarts the pipeline. `engine: "rust"` runs the Rust engine for
NFM and AM on a CU8 source; other modulations and other source formats fall back to
csdr. `LiveAudioStatus.engine` identifies
the engine actually used. Optional `engineFallback` is `binary-unavailable`,
`protocol-unsupported`, `input-format-unsupported`, `modulation-unsupported`,
`open-rejected` or `process-unstable`.

Optional `LiveAudioStatus.tone { ctcssHz, dcs, at }` reports the current or last
closed transmission's tone; `ctcssHz` and `dcs` may be null. DCS is
`{ code, polarity: "normal" | "inverted" }`. Tone is absent until reported and
cleared on retune or stop. Closed `live-audio:transmission` events attach analog
evidence to overlapping scanner observations at trusted frequencies.

### Network IQ burst buffering

`sources[].burstAbsorber.seconds` accepts 0–10 seconds. Omitted, network IQ sources
use a 2 s buffer; loopback sources use 0. Recordings and non-IQ formats are not buffered.
Set `seconds: 0` to opt out. The buffer adds no delay while the link is smooth.
See the [instrumentation record](engineering/LINK-BURST-2026-10-INSTRUMENTATION.md).

### ADS-B discovery anchors

Scanner discovery responses add optional `anchor: "decode"` and `aircraftCount`
fields. A decode anchor identifies a nominal emission channel from confirmed,
verified ambient decodes. All accepted evidence for a decode-anchored protocol
refreshes its anchor, including when a spectrum observation covers the channel.
Currently only ADS-B at 1090 MHz is eligible. Its `proof` has kind `decoded` and
transport `ambient`. When `anchor` is `"decode"`, `measuredOffsetHz`, `bandwidthHz`,
`airtimeMs`, all `signal` statistics, and observation spectrum fields (`obwHz`,
`peakDbfs`, `meanDbfs`, `snrDb`, `floorDbfs`, `thresholdDb`, `dutyCycle`) are required
numeric zero placeholders, not measurements; `obwMethod` is `"on-bins"`.
Clients must use the anchor flag to hide these unavailable measurements. `aircraftCount` is the number of distinct
confirmed ICAOs in the inclusive preceding 60 seconds, capped at 4096, and ages through a timer at aircraft expiry (confirmation +
60,001 ms for the inclusive window), with discovery updates subject to the 5-second rate limit. Decode anchors are separate from nearby spectrum carriers and use normal
scanner retention. See [decode-anchored ADS-B](engineering/scanner-rules.md#decode-anchored-ads-b).

For a fresh decode anchor (the target is the anchor discovery itself, at its exact
frequency with zero bandwidth, and `aircraftCount` is above zero or its last
confirmation is within 60 seconds), Identify completes immediately with no decoder
trial. A stale anchor, or any other target near 1090 MHz, runs a normal trial. The result
includes `alreadyDecoded: "already decoded: ADS-B, N aircraft"`. The anchor has no
individual ICAO identity; its per-aircraft count window is memory-only and resets to zero
on restart. Journal and discovery updates use a 10-second last-seen bucket and a
5-second rate limit, with latest-state flushing on stop; removing an anchor publishes
only the delete, and its unpublished state is discarded. Source id changes
create a separate anchor.
