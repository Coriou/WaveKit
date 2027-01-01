# WaveKit Architecture

This document describes WaveKit's internal architecture, component design, and data flow.

## System Overview

WaveKit is a TypeScript-based SDR stream processing framework that:

1. Connects to an RTL-SDR over TCP (`rtl_tcp`, e.g. a Raspberry Pi running the SDR host or a local
   USB dongle behind `rtl_tcp`); an SDR++ network sink and recordings also work as sources
2. Multiplexes audio streams to multiple decoders in parallel
3. Manages decoder process lifecycles with auto-restart
4. Exposes decoded data via REST API and WebSocket
5. Streams decoded audio over TCP
6. Demodulates IQ to live audio over HTTP

The web app (`web/`) is the main user interface; the CLI dashboard (`cli/`) and your own scripts
use the same API.

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                              WaveKit Container                               │
│                                                                             │
│  ┌─────────────┐    ┌─────────────┐    ┌─────────────────────────────────┐ │
│  │   Source    │    │   Fanout    │    │        Decoder Manager          │ │
│  │   Manager   │───▶│   Manager   │───▶│                                 │ │
│  │             │    │             │    │  ┌─────┐ ┌─────┐ ┌─────┐       │ │
│  │ TCP Client  │    │ Multiplexer │    │  │dsd  │ │multi│ │readsb│ ...  │ │
│  │ Auto-reconn │    │ Backpressure│    │  └─────┘ └─────┘ └─────┘       │ │
│  └─────────────┘    └─────────────┘    └─────────────────────────────────┘ │
│         │              │      │                  │                         │
│         │              │      │                  ▼                         │
│         │              │      │     ┌─────────────────────────────────┐   │
│         │              │      │     │         API Server              │   │
│         │              │      │     │                                 │   │
│         │              │      │     │  REST /api/*    WebSocket /ws   │   │
│         │              │      │     └─────────────────────────────────┘   │
│         │              │      │                  │                         │
│         │              ▼      ▼                  ▼                         │
│         │       ┌──────────┐  ┌─────────────┐  ┌─────────────────────────┐ │
│         │       │LiveDemod │  │ Tuner Relay │  │        External         │ │
│         │       │HTTP :8081│  │  TCP :1234  │  │        Clients          │ │
│         │       └──────────┘  └─────────────┘  │  Web app, CLI, Players  │ │
│         │                                      └─────────────────────────┘ │
│         ▼                                                                   │
│  ┌─────────────┐                                                            │
│  │   Audio     │                                                            │
│  │   Output    │                                                            │
│  │  TCP :8080  │                                                            │
│  └─────────────┘                                                            │
└─────────────────────────────────────────────────────────────────────────────┘
```

## Core Components

Before opening stores or starting file logging, the entry point checks the scanner
format marker and versioned state files. A newer format or a marker read error selects [read-only startup](DOCKER-RUNTIME.md#when-wavekit-says-a-newer-version-saved-the-state)
for the process lifetime, including shutdown. The scanner starts its spectrum service
without scan jobs, maintenance or writer admission. The API refuses edits after access checks.
The core also reads scanner history before backup or cleanup, reusing that read for
replay. A failed or stalled read selects the same read-only path with Activity enabled.
On a writable start, the core publishes and syncs the format marker before opening state
writers, even with the scanner disabled. A failed publication keeps the core read-only.
Every start syncs the marker directory. Until the store is populated, it also retries every parent sync. In protected mode, new
scanner directories are private (0700) and backups omit disposable IQ captures.

### SourceManager

Manages TCP connections to SDR sources with automatic reconnection.

**Location**: `src/core/source-manager.ts`

**Responsibilities**:

- Establish TCP connections to rtl_tcp (or an SDR++ network sink), or read recording files
- Auto-reconnect with exponential backoff (2s → 4s → 8s → max 30s)
- Emit connection events and data rate metrics
- Track source capabilities (sample rate, format, exclusivity)
- Exclude incompatible sources before ranking receivers for a decoder. When the selected
  receiver or all available receivers are incompatible, decoder status reports the required
  input and the decoder waits for a compatible receiver.
- Require `U8_IQ` when assigning an IQ source to a decoder. Both raw decoder branches and the
  channelizer read unsigned byte pairs. Other formats such as `S16_IQ` remain available to
  consumers that support them, including the spectrum display.
- Report why the last connection attempt failed (`connectFailure`: a closed error class and a
  fixed hint, `src/core/source-manager-connect-failure.ts`)
- Rotate an rtl_tcp U8_IQ source through its configured `candidates` (primary first; an endpoint
  that never delivered a data payload is left after one failure (a header alone does not count;
  one that sends bytes without an `RTL0` header delivers, with an unknown receiver), a
  delivering one after `SOURCE_CANDIDATE_RETRIES` losses) and report the endpoint in use
  (`candidate`)

With [`make usb`](DOCKER-RUNTIME.md#use-a-directly-connected-usb-dongle), the
host supervisor sends USB presence, probe outcome and listener state over IPC.
The launcher serves `/api/status` on an ephemeral loopback port. The container
reaches both this endpoint and `rtl_tcp` through `host.docker.internal`.
The SDR host poller updates the verdict every second. TCP reconnection follows
the usual backoff independently, and only incoming IQ confirms reception.

**Source intake** (`src/core/iq-hub/`): every network source gets and dials its socket through a
`SourceIntake`. The default is Node's own TCP socket (`new net.Socket()`, `connect(port, host)`).
Hub intake is **opt-in** (`WAVEKIT_SOURCE_INTAKE=hub`): a `wavekit-iqhub` process per source
([`native/wavekit-iqhub/README.md`](../native/wavekit-iqhub/README.md)) owns the `rtl_tcp`
connection on its own thread, and SourceManager reads a front sink over a Unix socket that replays
the header, delivers the stream with counted whole-frame gaps and forwards tuner commands
upstream in order. A front more than 6 s behind skips whole frames and reports each skip (counted
loss; SourceManager emits `intake-gap`), so the receiver's sender never falls behind. Tuner-command
receipts follow the hub's exact placements: the tuning ledger records each one at the Node payload
position the hub placed it at (parked until the stream reaches it), a read past a frame written
and not yet placed reads `settling`, and the settle adds the hub's measured upstream backlog to
the in-flight bound. A command the hub never placed (its front ended or closed first) gets no
receipt and raises no doubt: it touched no delivered byte. A placement that disagrees with Node's
own accounting (the hub read command bytes before Node registered them, a placed position its gap
history maps elsewhere, or a placement below an earlier one) fails the connection with
`IQHUB_PLACEMENT_MISMATCH`: the ledger doubts the session from the write position, the session
ends, and the next one starts unverified, so the tuner re-sends. `WAVEKIT_IQHUB_BIN` names the binary
(default `/usr/local/bin/wavekit-iqhub`) and `WAVEKIT_IQHUB_STATS_DIR` (a bench diagnostic) gives
each hub a stats file; startup stops with a configuration error naming the variable whose value
is unusable. Unset or `socket`
keeps today's path; any other value stops startup, naming the accepted values. Hub intake applies
only to `rtl_tcp` `U8_IQ` sources whose host is an IP address (a host name keeps the socket path).
The hub bounds its own connect phase (start, configure, the 5 s upstream connect), so a hub fault
is never counted as a receiver timeout: failures the hub causes carry `IQHUB_*` codes and never
count as receiver connect failures or toward the endpoint fallback. The image ships the binary
at `/usr/local/bin/wavekit-iqhub` (the `WAVEKIT_IQHUB_BIN` default).

**Key interfaces**:

```typescript
interface SourceConfig {
	id: string
	type: "rtl_tcp" | "sdrpp-network" | "recording"
	host?: string
	port?: number
	filePath?: string // For recording sources
	caps: SourceCaps
}

interface SourceCaps {
	kind: "audio_pcm" | "iq" | "recording"
	sampleRate: number
	format: "S16LE" | "FLOAT32LE" | "U8_IQ" | "S16_IQ"
	exclusive: boolean
}
```

**Events emitted**:

- `connected` — Source connected successfully
- `disconnected` — Source disconnected (with error if applicable)
- `data` — Raw data received
- `metrics` — Data rate metrics (every 5s)
- `caps-changed` — Source capabilities updated (e.g., sample rate change via TunerRelay)
- `rtl-tcp-header` — A session's rtl_tcp header was read (before its first payload)

### Receiver identity

Learned state is kept per physical receiver, inside the one state directory, so a USB dongle's
spurs, floors or pre-band gain never apply to the Pi receiver.

- `src/core/receiver-identity.ts` (pure): the key `unit:<unitId>` (the sdr-host's persisted
  unit id) or `serial:<vendor>:<product>:<serial>` (non-default serials only; strength `unit`),
  `source:<source>|model:<tunerType>:<gainCount>` from the rtl_tcp header (`model`), or
  `unknown`. The sdr-host's per-process `receiverId` never forms a key. Every component is
  Zod/charset- and length-checked first; `pathSegment` turns any string into one collision-free
  path segment.
- `src/core/receiver-identity-tracker.ts`: per connection, the identity from the header,
  upgraded by a validated sdr-host answer while the source is on its primary endpoint. Each
  connection kicks a poll (`SdrHostPoller.pollNow`) and waits for the first poll result
  (`identity-result`, emitted right after `/api/status`, success or failure) whose request
  started at or after the connection opened; a hard bound (3 request timeouts + 1 s, 7 s by
  default) is only a safety net. When a unit answer is expected (the sdr-host is configured,
  answered before, or the source's last receiver was a `unit` key), a failed result does not end
  the wait: a Pi reboot or sdr-host restart has rtlmux listening before the sdr-host API, so the
  connection asks again every second (`pollNow(id, true)`, past the failure backoff and without
  growing it) and settles on the `model` key only at the bound. It never downgrades within a
  connection and is recomputed on each new connection. It emits `connection` on every disconnect and connect, `settled` on every
  settle and `identity` on a change; `src/core/receiver-identity-wiring.ts` connects it to the
  learned state, the tuner (`noteReceiverBound`) and the source status (`setReceiverStatusSource`).
- `src/core/receiver-identity-state.ts`: binds each tracked source (rtl_tcp U8_IQ) to its
  receiver's namespace `engine/receivers/<source>/<key>/` in the scanner state directory for the
  spectrum engine state and occupancy. On a change it saves the running state under the old
  receiver and loads the new one's (`SpectrumService.replaceLearnedState`, which recreates the
  pipeline, and first waits for an engine still opening). A connection boundary makes the source
  pending until the next settle: the state so far is exported under the bound receiver and stays
  applied read-only (loads read it, writes are dropped); the same key settling again costs no
  swap and no pipeline restart. Exports the store cannot take yet are held in memory per receiver
  (at most 4 per source) and written once it is writable. A per-source generation makes a load
  that a switch overtook read again, and drops a write whose export straddled a switch. An
  unknown receiver gets nothing applied and nothing written. The un-namespaced state from before
  is adopted once (`<stateDir>/receiver-namespaces.json` records `adoptedBy`, what it still
  `owed`, and `takenOver`): by a `unit` key, or by the `model` key only on a source without an
  sdr-host; the pre-band gain at that binding (no scanner needed), the spectrum files copied (not
  moved) once the scanner store is writable while that receiver is bound. A `unit` key new on a
  source that does not adopt starts from the source's `model` namespace of its model, once per
  `model` key. The first `unit` key on a source whose `model` key learned while nobody adopted (an
  sdr-host without `unitId`, updated later) adopts, and takes that `model` namespace over only
  when no legacy file exists; else the legacy files win whatever their age, and the legacy
  pre-band gain record comes before the `model` key's. A
  pending window that spans more than one new connection (an unsettled connection to another
  receiver, then back) reloads the settled key's saved state instead of keeping what the engine
  learned in memory meanwhile (one swap). `unit:` names the sdr-host install (its state
  directory), not the dongle: a dongle swapped on the same sdr-host keeps the namespace, so give
  the install a new unit id after a swap (docs/SDR-HOST-SETUP.md). One INFO line
  per change: `Receiver changed: <old> -> <new>; learned state <fresh|resumed|adopted|none>`.
- `TunerController` keeps the pre-band gain records per receiver key
  (`tuner-band-gain-saved-receivers.json`; `tuner-band-gain-saved.json` keeps the un-keyed
  format older images read) and gates the reconnect restore: accepted tuning (gain included)
  is replayed only to the receiver it was accepted on (a unit owner also matches a header-only
  identity of the same model until the sdr-host answers, so another unit of that model may get
  the replay; on a candidate endpoint without sdr-host that is never corrected). Another
  receiver gets the configured baseline (under a plain-resume hold: the values stay, unverified),
  and its own earlier tuning comes back if it had one. Tuning accepted while the receiver was
  unknown is dropped at the next identified receiver.
- Scanner discoveries and recordings stay shared. GET /api/sources shows `receiver` and
  `candidate`.

### FanoutManager

Multiplexes a single audio stream to multiple decoder consumers.

**Location**: `src/core/fanout-manager.ts`

**Responsibilities**:

- Accept source stream as input
- Create independent buffered branches for each decoder
- Handle backpressure without blocking the source
- Warn when a congested branch actually drops input (entering drop-mode alone is
  flow control: the burst absorber holds the next chunks until the branch drains)

**Key design decisions**:

- Each branch has independent buffering sized in milliseconds of signal: once the
  fanout knows its source byte rate (`setByteRate`), a branch without an explicit
  mark holds 250 ms per side (1 200 000 bytes at 2.4 Msps CU8, 512 000 at
  1.024 Msps), never less than 256 KiB. The live-demod branch and the channelizer
  input size themselves the same way from the source caps (the channelizer input
  with 1 s per side). The source router
  calls `setByteRate` when it learns a source's caps, and a rate change resizes
  the derived marks of existing branches (a soft mark in the fanout's congestion
  check; a stream's own mark is fixed at construction). Measurements:
  [PERFORMANCE.md, "Branch marks in signal time"](PERFORMANCE.md#branch-marks-in-signal-time-2026-10-30).
- When the burst absorber overflows or a branch drops IQ, the channelizer marks
  the loss in its own input and resets its filters there. A mark at the last
  complete sample is reported without waiting for more IQ. The mark travels on a
  separate pipe, so a little IQ can overtake it.
  On disconnect, the `Channelizer torn down` log gives the generation's total
  `droppedInputBytes` and the last loss position `lastGapAtInputByte` if any.
  These include marks still in flight when channel events stop.
- Real-time priority: prefer dropping data over blocking source
- Data is copied to each branch (no shared buffers)

**Events emitted**:

- `backpressure` — Branch buffer is full
- `branch-added` — New branch created
- `branch-removed` — Branch removed

### Core channelizer (opt-in)

Cuts exact-rate channels out of a source's IQ in one native process instead of one csdr front end per decoder. Spec: [channelizer addendum](superpowers/specs/2026-10-09-core-channelizer-prototype-addendum.md).

**Location**: `src/core/channelizer/` (`ChannelizerManager`), `native/wavekit-chan/` (Rust)

- **Open channels are readable**: `GET /api/diagnostics` lists them with what the manager knows of their cost ([API](API.md)).
- **Opt-in twice**: `channelizer.enabled: true` constructs the manager in `src/index.ts`, and each decoder instance opts in with `useChannelizer: true`. Both default to false; with either off the decoder reads its raw fanout branch exactly as before. A decoder with `useChannelizer` but no channel request (not yet migrated, addendum §7) also stays on raw fanout. readsb and lora-meshtastic are never channelised.
- **One `wavekit-chan` per source**, spawned lazily on the first channel request and stopped when its last channel is released. It reads raw CU8 (a live IQ source or a CU8 recording) from fanout branch `channelizer-<sourceId>` on stdin, takes JSON-line requests on fd 3 (`--control-fd 3`) and emits events on stdout. Each channel is a Unix socket `<channelizer.socketDir>/<sourceId>-g<generation>/<channelId>.sock`. By default (`WAVEKIT_CHANNEL_INPUT` unset or `direct`) that socket is the decoder's stdin, so channel bytes never wait for the core's main thread; `WAVEKIT_CHANNEL_INPUT=relay` pipes it through Node instead, and scanner taps and scanner probe decoders always use the relay ([PERFORMANCE.md, "Direct channel input"](PERFORMANCE.md#direct-channel-input-2026-11-17)). The input branch holds 1 s of CU8 per side at the input rate (`CHANNELIZER_INPUT_BUFFER_MS`; 4.8 MB at 2.4 Msps), with `channelizer.inputHighWaterMark` as a floor.
- **Admission failures are suspensions, not crashes**: `channel-outside-capture`, `channel-request-invalid`, `channelizer-unavailable` (core-internal; the status DTO shows `suspended: true` without a `suspension` object). `channelizer-unavailable` decoders are retried every 15 s; after 5 unexpected `wavekit-chan` exits within 60 s a source gets no respawn until the oldest exit leaves the window.
- **Carrier frequency correction, per channel**: a request with `afcMaxHz` (within (0, `bandwidthHz` / 2]) gets `native/wavekit-chan/src/afc.rs` on its output, when the process's `ready` offered `afc` (the manager leaves the field out for an older binary, with one warning per source). It measures on a 6.3 kHz low-passed copy of the uncorrected samples, per 5 ms block: gaps (no constant envelope, or 6 dB below the transmission), unmodulated blocks (spurs, long runs of one symbol; never counted) and modulated ones (6 dB above the transmission: a new one). The target is the midpoint of the outer frequency levels (5 % and 95 % points of a power-weighted histogram over the transmission's first 85 ms); the output is delayed 90 ms (part of the reported group delay), and when the transmission's first block reaches the output its correction is decided once and kept to its end: the target if at least 200 Hz plus 2.5 standard deviations of the data off and the transmission had no gap (TDMA bursts stay uncorrected), else 0 Hz. It holds through gaps under 250 ms and resets after one, on a retune to another frequency and on an input gap (a capture recentre keeps it). Without `afcMaxHz` the output is unchanged bit for bit. Recorded-capture replay (`wavekit-iqcap`) has no correction. dsd-fme asks for it (`carrierCorrection`, [DECODER-GUIDE](DECODER-GUIDE.md#dsd-fme-carrier-frequency-correction)); about 100 ns per output sample, 0.5 % of a desktop core per 48 kHz channel (`examples/chan_bench.rs`).
- **Channel churn reuses the process**: opening, closing and retuning a channel are control messages to the running generation; they never restart `wavekit-chan` or re-create its fanout branch. A close that is not confirmed within 250 ms returns to the caller and keeps that channel id fenced until `closed` arrives; other channels are untouched. Only a liveness watchdog retires a generation for being stuck (cause `unresponsive`): the runtime writes a throttled `progress` line (at most every 100 ms, also between channel steps of a long block) carrying the stdin bytes it has finished, and the manager retires the generation only when it owes work (a pending control reply or written-but-unacknowledged input) and has heard no event line for 2 s. Unacknowledged input counts as owed only once the generation has written its first `progress` line, so an older `wavekit-chan` without `progress` is never retired for input. A watchdog check that runs more than 250 ms after it was due means the whole host stalled (sleep, VM pause, memory stall) and froze the process too: the late part is not counted as silence, while silence accrued on time still counts, so a real wedge is still retired even under repeated late checks.
- **Shutdown**: the channelizer is destroyed after `decoderManager.destroy()` has released every channel.
- **Rate reporting**: a channelised decoder's rate plan (`src/core/channelizer/rate-plan.ts`) shows the channel rate as `frontendRateHz` and, when the decoder's own adapter still converts the channel (for example dumpvdl2 resampling a 512 kHz channel to 525 kHz), that adapter's rate and format as the decoder input; otherwise the decoder input is the channel itself.

**Known limitations**:

- **No decoder is gate-verified yet.** The golden gates (Property 15 raw-vs-channel equality per decoder, the dsd-fme voice A/B) and the capacity run are still pending, so `useChannelizer: true` on any decoder is an unverified prototype setting.
- **Channel open stalls input (Pi-class hosts)**: `wavekit-chan` designs a channel's filters on its input thread when the channel opens (about 34 ms worst measured on x86, for 2.048 → 1.05 Msps; wider or unusual rate splits cost more). While it runs no input is read, so every open (startup, a decoder restart, a re-request after invalidation) eats the input branch's slack, and an overrun drops bytes, which `mark-gap` turns into a discontinuity on every open channel. Before enabling the channelizer on a Pi-class host, either move filter design off the input path or measure the open stall there below 60 ms.
- **Eight channels under a CPU quota (capacity T36, ruling QH-16)**: all channel DSP runs on `wavekit-chan`'s single input thread, and its input branch then buffered only `channelizer.inputHighWaterMark` (262 144 bytes, about 64 ms at 2.048 Msps; since 2026-10-30 that value is a floor and the branch holds 250 ms of signal at the input rate, 1 s since 2026-11-22). With 8 AIS channels under a 4-CPU container quota, throttling stalls dropped 1.4–2.0 % of input as `input-gap` discontinuities on every channel (none with 6 CPUs), and unpaced the process reaches only about 1.0× real time at N = 8 (i5-1038NG7). N = 8 is not recommended on a ≤4-core host or under a CPU quota until the default buffer is raised and/or the AVX2/FMA path or per-channel DSP threads land; see `docs/CAPACITY-2026-10-10-CHANNELIZER.md`.
- **A capture-centre move keeps the process**: only a rate or format change ends a generation. On a move the manager closes the channels and sends `recenter` with the stdin byte position of the move, so a channel reopened at the new centre gets no sample from before that position. The position may be late, never early: it counts IQ still in the burst absorber and is read after the current distribution finishes. A position that cannot be trusted retires the generation instead. Decoders on those channels still restart, because some requests follow the capture centre and only the decoder can recompute them.
- Every channel invalidation (caps change, source disconnect/remove, `wavekit-chan` exit, or one channel dying on its own: client gone or socket error) restarts the channelised decoder. dsd-fme's `stop()` emits `call_end`, so a PTT spanning a retune is split and the digital-voice stream (:8082) has a gap.
- An input-branch drop sends `mark-gap`, which resets the channel filter state without a restart; expect AMBE errors around branch drops.
- A stale `caps.centerFreq` (SDR++ retuning the Pi without going through the relay) puts every channel centre on the wrong RF. Rate-truth only warns.
- With the capture centre unknown, mixing a decoder pinned to an absolute frequency with a centre-relative one is order-dependent.
- There is no DC removal or AGC anywhere in the channel path (FIR, NCO, polyphase only). Keep it that way: an IIR high-pass or fast AGC chops TDMA bursts (the `9ff133d` dsd-fme lesson).

### DecoderManager

Orchestrates decoder process lifecycles.

**Location**: `src/decoders/manager.ts`

**Responsibilities**:

- Create decoder instances from registry
- Start/stop/restart decoder processes
- Handle auto-restart with exponential backoff
- Track decoder health (running/degraded/faulted)
- Assign decoders to sources
- Load checked dsd-fme tunings as candidates before the first placement pass. The
  versioned digital memory file contains only decoder and source IDs, frequency
  and check time. The manager translates wall-clock age to its monotonic clock.
  Disk errors leave decoding available. See [Decoder guide](DECODER-GUIDE.md).
- Tell the settings view and PATCH route whether a decoder can use a channel list

**Health states**:

- `running` — Decoder is running and producing output
- `degraded` — Running but no output for configured timeout (default 30s)
- `faulted` — Crashed and exceeded restart limits

### DecoderRegistry

Plugin system for registering decoder types.

**Location**: `src/decoders/registry.ts`

**Responsibilities**:

- Store decoder factory functions
- Store decoder capabilities
- Create decoder instances on demand
- Query decoders by capability

### BaseDecoder

Abstract base class for "pure consumer" decoders that receive audio via stdin.

**Location**: `src/decoders/base-decoder.ts`

**Template methods**:

```typescript
abstract class BaseDecoder {
	protected abstract getCommand(): string
	protected abstract getArgs(): string[]
	protected abstract parseOutput(line: string): DecoderOutput | null
}
```

**Built-in decoders extending BaseDecoder** (or `IqDecimateDecoder` — a `BaseDecoder` subclass that adds csdr-based IQ decimation):

- `DsdFmeDecoder` — Digital voice (DMR, P25, YSF, etc.)
- `MultimonDecoder` — Pager protocols (POCSAG, FLEX, etc.)
- `Rtl433Decoder` — ISM band sensors (extends `IqDecimateDecoder`)
- `LoraMeshtasticDecoder` — Meshtastic LoRa packets (extends `IqDecimateDecoder`; csdr → Python wrapper around `gnuradio.lora_sdr`)

### NetworkProducerDecoder

Base class for decoders that run as network services.

**Location**: `src/decoders/network-producer-decoder.ts`

**Pattern**: Decoder spawns as a process, WaveKit connects to its output port.

**Built-in decoders**:

- `ReadsbDecoder` — ADS-B (connects to SBS/Beast/JSON output)
- `AisCatcherDecoder` — AIS (connects to NMEA/JSON output)
- `DirewolfDecoder` — APRS (connects to KISS TCP port)

### ExternalSdrDecoder

Base class for decoders that manage their own SDR hardware.

**Location**: `src/decoders/external-sdr-decoder.ts`

**Pattern**: Decoder controls its own RTL-SDR dongle, WaveKit only parses output.

**Built-in decoders**:

- `AcarsdecDecoder` — ACARS
- `Dumpvdl2Decoder` — VDL2

### API Server

Fastify-based REST and WebSocket server.

**Location**: `src/api/server.ts`

**Responsibilities**:

- Expose REST endpoints for control and status
- Handle WebSocket connections for real-time events
- Broadcast decoder output to subscribed clients

In legacy mode one `LegacyBrowserPolicy` checks the original Host and Origin
headers at Fastify's root (including upgrades) and before stream lookup on
both HTTP audio listeners. See [browser access](API.md#cors).

### Read-only regional and receiver metadata

The API registers encapsulated regional and receiver plugins beneath normal
root access hooks in both protected and legacy compositions. They have no
bootstrap exception, write operation, WebSocket bus or receiver consumer.
Strict raw input validation and explicit closed output serialization preserve
root denials and keep feature errors bounded. Regional framing precedes method
denial; receiver matched method denial precedes feature framing/input checks.

`createRegionalRegistry(createRegionalRegistration())` supplies one immutable
FRS evidence-pending manifest with null data. Explicit query region, optional
coarse context and national applicability remain distinct. It imports no
scanner/decoder bandplan data; numeric publication still needs current evidence.

`createReceiverCapabilitiesProvider` reads the SourceManager's synchronous
coherent accessors and the shared admitted REST command-policy descriptor.
Source incarnation, attempt and snapshot tokens share one bounded lifetime
namespace; old socket/recording callbacks cannot revive successor evidence.
At most 17 page candidates are captured/projected, including validated
lookahead. Literal RTL0 advertisement never supplies physical RF limits or
readback; all control physical/current values remain unknown.

Index owns receiver-provider disposal immediately after construction; ApiServer
borrows it. Shutdown and startup-failure cleanup wait actual API drain before
idempotent disposal, including legacy mode and constructor/bind failures.
Source teardown follows that dependency even when a generic shutdown handler
times out. The pure regional provider retains no active lifecycle resources.
These backend boundaries do not qualify browser TLS/proxy exposure, live RF,
receiver platforms, deployment or scanner activation.

### AudioOutput

TCP server for streaming decoded audio.

**Location**: `src/core/audio-output.ts`

**Responsibilities**:

- Listen on configured TCP port (default 8080), on every interface or only on `audio.host`
- Stream audio to all connected clients
- Handle client connect/disconnect gracefully

### TunerController

RTL-TCP tuner control used by the web app and the API (with an optional handoff to an external
client such as SDR++).

**Location**: `src/core/tuner-controller.ts`

**Responsibilities**:

- Maintain per-source tuner state (frequency, gain, PPM, etc.)
- Report [passive gain advice](API.md#passive-gain-advice) from
  `src/core/gain-advice-wiring.ts`. It subsamples CU8 on existing source data events and
  checks the histogram on metrics ticks. The controller adds a snapshot to REST and the
  tuner channel. A tuning write, session end or tuning doubt invalidates the
  run before the new state is published, even when the reported centre stays the same.
  The monitor has no command path.
- Send RTL-TCP control commands upstream via `SourceManager.writeToSource()`
- Toggle control mode (internal/external) for an external tuner client
- Apply relay command updates so the API state stays in sync with relay clients
- Answer the per-band gain for a frequency (`bandGainFor`, from `BandGainSettingsService` in
  `src/core/band-gain.ts`, snapped to the tuner's gain steps). `TunerArbiter` writes it on
  scanner hops (never while the snapshot's gain or gain mode is unknown) and restores the
  leased snapshot, including a gain-only restore when an operator or relay write takes the
  lease; operator retunes apply it only with `tuner.bandGain.applyToMyTuning` (serialised per
  source, the pre-band gain persisted by `BandGainSettingsService`)

### State backup

`src/core/state-backup.ts` checks the inventory before writable startup.
Scanner revision 2 takes a rollback copy when upgrading an existing revision 1
store. The snapshot stays at file version 1. Its total size can now exceed the
single-string limit of earlier readers. Backups skip temporary snapshot files.
The main writer reuses `discoveries.json.<pid>.tmp`. The worker adds
`.worker-<id>` before `.tmp` so a late worker cannot overwrite the main
writer's staged snapshot. Each removes its own previous file before
opening the name exclusively. After a clean history load, the protected
core checks the state lock before removing each abandoned snapshot file.
`prepareStateForStartup` stages the files and links together. Published IQ and
PSD evidence uses the same hard-link fallback as recordings. The backup flushes
the tree and a receipt containing a digest of the link list before changing
the format marker. An interruption before the marker change restarts the copy.
Afterwards, only the final rename needs to resume. Legacy partials, receiptless cleanup
remnants and mismatched lists remain unverified. Only `noteCleanLoad` retires backups, updating status
at retirement even when recursive cleanup fails.

The core logs preparation after five seconds. Progress during the walk, staging
and publication renews a ten-second inactivity deadline. Listening waits with
the writers because source state, Activity and recording services choose their
write permissions at construction. Only a failed or stalled backup starts the
core read-only. Shutdown stops the copy between operations and drains outstanding
writes before releasing the private lock. See [upgrade and rollback](engineering/scanner-rules.md#upgrade-and-rollback).

Before deleting a covered journal part, the writer advances `prunedThrough`
in `state-format.json` and syncs its directory. Startup carries this number
through migrations. A recovered snapshot is tagged so writing one cannot
by itself prove that missing history has returned.

After backup and before repairs, incomplete scanner replay freezes the names
of existing recordings and analog operations in a synced recovery directory.
Both admission and cleanup exclude that inventory. The active journal can
compact and rotate independently. See [recovering history](SCANNER.md#recovering-history).

### TunerRelay

Optional RTL-TCP compatible server that exposes the internal IQ stream to local
tuner clients (e.g., SDR++). It forwards control commands upstream to the
configured `rtl_tcp`/`rtlmux` source.

**Location**: `src/core/tuner-relay.ts`

**Responsibilities**:

- Listen for RTL-TCP clients and stream IQ data
- Forward tuner control commands upstream
- Track control ownership and client connections
- Emit relay activity for control-mode sync

### LiveDemodulator

Real-time IQ demodulation with an embedded HTTP audio stream.

**Location**: `src/core/live-demodulator.ts`

**Responsibilities**:

- Attach an IQ branch from `FanoutManager`
- Run the demodulation engine: by default (`liveDemod.engine` omitted or `csdr`)
  the csdr pipeline below. Opt-in `engine: rust` runs one `wavekit-chan` demod
  channel for NFM and AM (`src/core/live-demod/`); WFM, SSB, CW, DSB and raw, a
  non-CU8 source, a missing or too-old binary, or a crash-looping process fall back
  to csdr with the reason logged once and reported as `engineFallback`.
- Serve demodulated audio via HTTP `/stream`
- Hot-reconfigure modulation and DSP parameters

**csdr DSP pipeline (high-level)**:

```
IQ (U8/S16) -> csdr convert -> (optional IQ dcblock) -> csdr firdecimate
-> modulation demod (FM/AM/SSB) -> (audio filters) -> gain/limit
-> (optional deemphasis) -> audio stream
```

### Scanner

Signal discovery: finds activity on a source, confirms it with a probe decode, and reports each emitter once as a discovery. Operator guide: [SCANNER.md](SCANNER.md); spec: [scanner design](superpowers/specs/2026-10-09-signal-discovery-scanner-design.md).

**Location**: `src/core/scanner/` (`ScannerService`), `src/core/spectrum/` (`SpectrumService`, `SpectrumEngine`, `spectrum-worker`)

**Responsibilities**:

- Run scan jobs (in-window, sweep, passive per source, identify) with a job state machine and persistence (`jobs.json`)
- Arbitrate the tuner per source (one lease, test-mode settle markers, origin-tagged preemption, restore on end and on boot)
- Classify tracks from the spectrum and confirm them with ephemeral probe decoders and ambient decoder evidence
- Keep discoveries, observations and evidence (`DiscoveryStore`, journal and snapshot, recordings, PSD/IQ evidence, burst IQ captures)
- Hold configured decoders on a swept source (suspension reason `tuner-scanning`) and release them afterwards
- Rank decoder channels by activity: one channel activity ranker per process (`src/core/scanner/channel-activity.ts`, built in `src/index.ts`), fed by the scanner with spectrum blocks, tracks, decodes and replay outcomes, and read by the `DecoderManager` planner on the same monotonic clock to choose which paging and digital-voice channels run ([DECODER-GUIDE.md](DECODER-GUIDE.md))
- Serve `/api/scanner` and the `scanner` WS channel

**Data path:** the fanout branch `scanner-<sourceId>` → `SpectrumEngine` (copy-once batches, absolute sample index including drops, IQ ring) → `spectrum-worker` thread (`SpectrumPipeline`: FFT, floor, detector, tracker) → track events → `ScannerService` (classifier, crediting to jobs, `DiscoveryStore`, persistence) → REST/WS.

**Control path:** `JobRunner` → `SweepScheduler` / `TunerArbiter` (leases, test-mode markers, origin-tagged preemption, restore) → `TunerController`. `ProbePool` → `DecoderManager.createEphemeralDecoder` (offset transport with pre-roll), `DigitalVoiceService.addChannel`.

**Build:** a second esbuild entry, `dist/spectrum-worker.js`.

**Spectrum service:** `src/core/spectrum/` is a core service the scanner consumes (it never imports the scanner). `SpectrumService` ref-counts one engine per source; scanner consumers (`job:<id>`) and display clients (`ws:<clientId>`) are separate sets, and only scanner consumers produce `stream`/`released` events. It builds `spectrum:frame` per profile, keeps the occupancy history, and serves `/api/spectrum`. A future `wavekit-chan` pipeline host can run the FFT behind the same `PipelineHost` protocol.

**Spectrum frame kernel:** the spectrum worker's per-frame path (convert, window, FFT, power, impulse blanker, short path, frame track sums) runs in `native/wavekit-frame`, a dependency-free Rust crate built to one wasm32 SIMD artefact (`dist/spectrum-frame.wasm`) for every architecture. `src/core/spectrum/frame-wasm.ts` loads it into fixed memory; the JS path stays the fallback and the reference, bit for bit, and block stages stay in JS. Profiling benches for this path live in `native/wavekit-chan/examples/frame_path*` and `scripts/profile-*`. Costs and commands: [PERFORMANCE.md](PERFORMANCE.md).

**Wiring** (`src/index.ts`, step 7b): the scanner is built after the decoders and digital voice and started before any source connects, so a persisted lease is restored on the source's first data. It is always constructed: with `scanner.enabled: false` it runs no jobs, but its `SpectrumService` still serves `spectrum` subscribers and `/api/spectrum`. An unreadable snapshot or journal disables scanner writes through shutdown.

**Paused feed:** `SourceManager.pause()` closes a network source's connection without reconnecting and keeps its registration; `resume()` makes one attempt and the normal reconnect path restores tuning (always with the `restore` policy: `isResumedSession()` marks that connection for `tuner-wiring`). `LiveDemodulator` releases its pipeline while paused and restarts the same configuration on `live`. While the feed is not `live`, `isPaused()` is true and decoders on the source report `suspension.reasonCode: "source-paused"` (ahead of `tuner-scanning`); `feed-changed` re-evaluates them. Paused ids persist in `<stateDir>/source-feed.json` (`SourceFeedStore`; `src/index.ts` hands `SourceManager` the configured `stateDir`), so a paused source registers at boot without connecting and the boot log says `Source feed paused; not connecting until resumed` instead of `Connected to source`. Health and the degraded-mode monitor count a `paused` or `resuming` feed as intentional (`feedHeldOffline`), not as a lost source.

**Decoder hold:** while a sweep holds a source, every configured decoder on it reports `suspended: true` with `suspension.reasonCode: "tuner-scanning"`, ahead of rate and band checks, and a manual start answers 409 `SOURCE_HELD_BY_SCANNER`. Health does not count a held decoder as down (a faulted one still counts); `GET /api/status` lists the hold under `reasons`. Scanner probes are exempt and appear as `owner: "scanner"`, `ephemeral: true` decoders (`decoder:created` / `decoder:removed`).

### Recordings catalogue

A kept scanner analog file has a facts sidecar (`src/core/scanner/store/recording-facts.ts`) in
its operation folder beside the receipt; the catalogue reads it with the receipt into the item's
`facts`, and the store's one removal path deletes it with the file. Copy (ghost) detection
(`src/core/scanner/channel/copy-detector.ts`, one per wideband recorder) compares each kept file's
speech envelope with the recent kept files of the same source and writes a mutable mark,
`<storage>/copies/<operationId>.json` (outside `.analog-operations/`, so an older core's strict
operation-folder scan never sees it), through `AnalogOperations.writeCopy` (under the store lock,
one write at a time); the store keeps the marks in an in-memory index loaded at recovery, and its
`copy-changed` notice makes the catalogue take only that file's mark from the index (the WAV's stat
is unchanged, no file is read), which it serves as `copyOf`; the transmission DTO derives `copy`
from those items alone. `GET /api/storage`
(`src/core/storage-report/`) splits the scanner storage area into its folders (`parts`) in the
same bounded, cached walk.

`src/core/recordings/inventory.ts` serves `GET /api/recordings` from an in-memory catalogue of the
dsd-fme call recordings and the scanner recording folders, so a listing makes no filesystem call
once warm. It is built in the background at start (scanner folders newest change first; listings
answer `indexing: true` meanwhile), then kept current by targeted re-checks: scanner `discovery`
events whose recording count changed, merges and deletions, the scanner's `recordings-removed`
event after retention, ended digital-voice calls (that decoder's directory, newer calls only;
`src/core/recordings/catalogue-wiring.ts`, wired in `src/index.ts`) and Keep or delete through
`invalidate(id)`. The catalogue stays in date order. The [frequency summary and alternate
orders](API.md#get-apirecordings) share the list's single synchronous catalogue pass after
the indexing wait, including its visibility and search checks. Groups use visible channel
centres in the active plan. Only distinct off-grid readings need sorting to bound the
fallback groups. All grouping state lasts for one request. A paced reconcile re-reads
one folder at a time for anything else. Every indexed
file passed the download's verification when it was indexed; `open(id)` verifies again at request
time. At most 50 000 entries, newest first; past it only the oldest are left out.

### Activity ↔ recording links

One id joins an Activity row and its recording in both directions: the recording's keep key. The
row carries it in its summary (`recording`) and in one `recordingId` ref; the catalogue item names
the row (`activityEventId`, from the store's in-memory link index). Producers:

- For digital calls, `src/core/dv-tap/capture.ts` takes each decoder's UDP
  audio before listener mixing. It joins the decoder outputs and voice events
  and releases a completed clear call to `src/core/dv-recorder/`. Each placement
  owns its socket and voice state. A private output field identifies that socket
  while Activity retains the parent decoder id. The decoder snapshots its
  input channel at the first sync and passes it to the tap and both Activity
  events, including when later frames confirm a call. The recorder reserves the
  observed end before writing, so removing the decoder or waiting for the
  catalogue cannot expire the link. It links the file by decoder and call id
  after commit. The tap transfers the blocks without copying PCM. The writer
  yields before the first block and after every 64 blocks. Activity verifies
  the decoder, protocol, call id, final slot and start instant against the
  binding on both write paths and on read. The same check admits the call start
  and row frequency to the in-memory link index at commit, late link and reload.
  The catalogue reads both from that index for listings and key lookups.
  It checks the PCM digest at index and open. A native file cannot use the app namespace.
  Existing native links still require matching D-STAR or YSF protocol and
  clear evidence. The app decoder factory disables new native file lookups.
- Digital Keeps retain deletion protection in `recording-keeps.json`, which older
  versions can still read. Back up `recording-call-proofs-v2.json` alongside it.
  The latter records which clear verdicts meet the current rule, matched by key,
  Keep time and byte count. Without that proof, playback needs a clear linked
  row. An indexed refusal always blocks playback.
- scanner analog recordings: the scanner emits `recording-kept` at the irrevocable commit of a file
  (after any provisional hold), and `src/core/activity/recording-links.ts` admits one
  `recording-change` row. A discarded file never commits, so it never gets a row.
  At final keep the wideband recorder clips accepted track spans to the part's
  available input and dates them from the clock captured at file open.
  Activity uses the first detection for `producedAt` and indexes the row on that
  time. The link still measures playable audio in output frames. Receipt time
  (`receivedAt`) and file commit time (`finalizedAt`) stay separate.
  At commit the scanner combines the file's audio evidence with confirmed
  decodes of its own observation. Activity derives the searchable title
  from the content code. An undecoded `pager-burst` or `data-burst` is
  **Digital signal**. **Data** is reserved for `decoded-data`. A confirmed
  POCSAG, FLEX or APRS decode gives the protocol name. Neither payloads nor identifiers
  enter the recording title. This classification has no role in retention.
  The optional `noClearVoice` fact travels the same way, from the facts sidecar to
  the Activity row and the listing. It is for display only.
  The writer puts the stored content and signal span in the same bounded link
  index at commit and on reload. The catalogue reads both from memory. Pruning
  the row or dropping the link removes those measurements from the listing.
  Activity assigns a recording's category from the same content code
  when it writes the row. The scanner remembers up to 1,024 unnamed parts
  without possible speech until a matching decode arrives or the scanner
  restarts. A late decode must pass the same observation and signal span
  checks. Replay timestamps alone cannot locate a message. The capture service
  uses the actual command start and output length to bound gap-free captures
  in source samples. The scanner keeps the latest replay bounds for up to
  1,024 observations in memory and requires the entire capture to fit inside
  the observation and the file's detected span before naming it.
  The writer updates the linked summary, category and text index
  together. Detail and link reload read the corrected content from the summary.
  The link listener marks those changes so the Activity subscription hub can
  send one bounded list of changed event IDs per socket after commit. The web
  app reads individual records it already holds and leaves paging unchanged.

Activity search and replay apply `hasRecording` to the summary after call privacy checks.
For `false`, the reader also admits `dsd~` links as candidates because the call check can
hide them. It reads one page of candidates plus the usual lookahead. Skipped rows advance
the cursor even on an empty page. Facets and the channel match probe use stored refs.

Adding or removing a link only changes `summary_json` and `activity_refs`. The original `record_json` and `record_bytes` stay as
received, so retention counters never move. `recording-links.ts` also removes links of deleted
files: a key a complete catalogue lacked on two sweeps 90 s apart is unlinked (`hasKey` answers
null, "cannot tell", while the catalogue re-indexes, met an error or left files out). Rows a
fair-share delete removes report their links, so the index never names a deleted row for long. Stores written before links are
backfilled on the writer thread after the open, 500 voice rows per transaction with writes between
chunks, resumed from `store_meta.recordingLinkBackfill`; then the writer sends the full link set
for the index.

### Transmission identity

One transmission (one over on one channel, or one digital-voice call on one lane) gets one id,
`tx_<ULID>`, from an in-memory registry (`src/core/transmissions/`). The core builds one registry
(`composeTransmissions` in `compose.ts`, called once by `src/index.ts`) and hands each producer a
narrowed port of it: the live demodulator claims an id when it announces a transmission, a scanner
observation when it opens (a max-duration roll-over successor continues its predecessor's id), and
dsd-fme when a call is published. Two claims on one source and channel at the same time share an id;
claims on channels 6.25 kHz or more apart never do. Everything derived from the artefact copies the
id: the live and scanner Activity rows (`txId` in the record, a `txId` ref), a call's outputs and
voice-call state, a kept file's facts (`txId`, `moreTxIds`) and the catalogue item. intent.json and
receipt.json carry none, so an older core still reads the operation folders.

The registry is memory only and bounded: at most 528 open transmissions per source and 4,224 in
all (a claim past either is refused and the artefact goes out without an id), 1,024 bare and 2,048
artefact-bearing closed ones (the oldest dropped first, the latter for at most 6 h), 30 minutes per
transmission, 16,384 aliases. A lost source closes its transmissions `source-lost`, a new spectrum
epoch closes the older epoch's `retune`, a dsd-fme restart closes its run's `decoder-restart`, and
shutdown stops its sweep. `GET /api/transmissions/:ref` reads it, then the stored Activity rows and
the catalogue index for an id it no longer holds.

A digital call ending before its start closes at its start as incomplete and unclean.
It offers no audio. A duplicate end cannot change a closed call or end its successor.
A forced close ends every active claim at the cut, even if a different claim already ended.
A rollover waiting for its successor has no active claims and keeps the last reported end.
The recorder can finish after the scanner observation closes. While its alias still identifies
one transmission, a final noise discard can supply a missing `noAudioReason` without changing
the closed claim or its first refusal. This moves a bare entry into the artefact ring.
A recording alias takes precedence over that verdict.

### Dynamic Sample Rate Handling

Sample rate changes, whether made through the API (the web app) or by a TunerRelay client such
as SDR++, are propagated through the system automatically:

```
API / TunerRelay → SourceManager → caps-changed event
                                          │
                    ┌─────────────────────┼─────────────────────┐
                    ▼                     ▼                     ▼
            LiveDemodulator       DecoderManager         WebSocket
            (restart pipeline)   (restart decoders)     (broadcast)
```

**Key behaviors**:

- **TunerRelay** intercepts sample rate commands (cmd 0x02) and emits `sample-rate-changed`
- **SourceManager** updates source caps and emits `caps-changed`
- **LiveDemodulator** restarts its csdr pipeline with new decimation rates
- **DecoderManager** gracefully restarts affected decoders
- **WebSocket** broadcasts `source:caps-changed` to connected clients

## Data Flow

### Audio Pipeline

```
SDR Source (rtl_tcp)
       │
       │ TCP connection
       ▼
SourceManager
       │
       │ Node.js Readable stream
       ▼
FanoutManager
       │
       ├──────────────────┬──────────────────┐
       │                  │                  │
       ▼                  ▼                  ▼
   Branch 1           Branch 2           Branch N
   (PassThrough)      (PassThrough)      (PassThrough)
       │                  │                  │
       │                  │                  │
       ▼                  ▼                  ▼
   dsd-fme            multimon-ng        rtl_433
   (stdin)            (stdin)            (stdin)
       │                  │                  │
       │ stdout           │ stdout           │ stdout
       ▼                  ▼                  ▼
   Output Parser      Output Parser      Output Parser
       │                  │                  │
       └──────────────────┴──────────────────┘
                          │
                          ▼
                   DecoderManager
                          │
                          │ DecoderOutput events
                          ▼
                   WebSocket Broadcaster
                          │
                          ▼
                   Connected Clients
```

### Live Demodulation Pipeline

```
SDR Source (rtl_tcp)
       │
       ▼
SourceManager
       │
       ▼
FanoutManager
       │
       ▼
LiveDemodulator
       │
       ▼
HTTP /stream (audio)
       │
       ▼
Players (ffplay, VLC, browser)
```

### Scanner and Spectrum Pipeline

```
FanoutManager → branch scanner-<sourceId> → SpectrumEngine → spectrum-worker (FFT, floor, detector, tracker)
   → SpectrumService (spectrum:frame per profile, occupancy) → ScannerService (classify, probes, discoveries) → REST/WS
```

### Tuning trust

One owner, `TuningLedger` (`src/core/tuning-ledger.ts`), created and fed by `SourceManager`:
per source, sessions (one connection from its first payload byte to its close), the payload
position of each session, a receipt for every tuning frame flushed to the receiver (at the
position of the flush, with its writer: operator, scanner, assert or relay) and doubts (an
untracked retune, a host-centre mismatch, a pipeline error, a rate mismatch). A sample range is
trusted only when the last frequency and sample-rate receipts before it were flushed on the same
session, the range starts at least the settle after them (`network-settle.ts`: the larger of the
link's configured settle and an in-flight floor, an estimate of 512 KiB for the two TCP buffers
between the receiver and the core), no doubt was raised since, and their values are the centre
and rate the result was computed at. A scanner hop's detected test-mode marker moves its frame's
boundary earlier, to the marker's upper-bound position (`TuningLedger.lowerBoundary`, never below
the frame's own position). Everything else is `unverified`: a fresh core, a reconnect, a missing
ledger.

Readers only: the spectrum engine stamps every block summary, track (by the blocks its
frequency was measured on: a track on air when a proof settles has its centre measured again
from the first proven block, and is trusted once it comes from proven blocks only, never
back-dated) and transient by the ledger on its sample range; a scanner hop's samples need the hop's own frequency receipt
(`TunerArbiter` hands it to the engine), and the arbiter's same-centre skip and rate re-send
read the ledger too. Engine starts, pipeline restarts and stream openings carry no label;
pipeline epochs only reset the DSP. The engine places a branch's samples in the session by an
anchor (bounds on where position 0 lies in the bytes offered to the branch); bytes the burst
absorber loses widen it (fail closed, never a lost map), and each unverified block is counted by
the check that failed (`trustShadow.unverifiedBlocks`). A sweep's dwell counts only its hop's
trusted blocks, and assert rule 2's re-send of a hop goes through the job holding the lease, so
the re-sent hop's epoch is the job's own (re-send asks while one is still queued are that one). A
visit whose hop never proves is left after 4 × the larger of its dwell and its settle, at least
15 s (`hopSkips.unproven` in the job's progress), so a standing doubt cannot stall a sweep. Decoder provenance, live-audio evidence and the analog
transmission frequency read `trustNow` (the live edge). Recorder, discoveries and IQ capture read
the label on the epoch or track; the current epoch also names where its trusted run of blocks
starts (`trustedFromSample`), and a recording's pre-roll never reaches before it; a recording or
channel tap ends when that run ends or restarts. `TuningUnprovenTracker` (beside the ledger, fed
by the tuner controller's block reasons) names one cause per source while its centre or rate is
unproven (`tuningUnproven` on `GET /api/sources`), and the engine's reason while the ledger proves
both but the engine's newest block reads unverified. A plain resume's hold gives the tuning back
only while a fresh sdr-host reading lists exactly one rtlmux client while this core's connection is
up (`port-matched` when its port is the connection's, `sole-client` otherwise: a NAT may rewrite
it) and no relay client is attached (`TunerController.plainResumeTakesTuningBack`, the one decision;
`tuning-ledger-receiver-free.ts`), on a reading whose client list is newer than the connection's
session and the last doubt on its centre or rate (an untracked-retune doubt reads as another client
until such a reading says free). The sdr-host serves the list of its own last rtlmux stats poll, so
the list's time is bounded from the reply, not the poll: the poll's start minus the reported list
age (`sampling.stats.ageMs`) minus 3 s for the sdr-host's stats request, or minus 33 s without an
age (`receiverClientsListedAfter`); `POST /api/tuner/:sourceId/take-back` re-proves both fields in one
call and ends the hold only once both writes succeeded. A command
whose frame tuned a stream that starts at a queued reconnect boundary gets its DSP epoch once
that boundary is applied, at its receipt's position in the new stream. A client that retunes the receiver behind the core's back is
invisible until a detector raises a doubt. A host-centre mismatch also moves the engine's epoch
to the centre the host reports; the next poll that matches the source's centre again moves it
back, so the blocks after the core's re-sent tuning can be trusted again.

### Event Flow

```
Decoder Process
       │
       │ stdout line
       ▼
BaseDecoder.parseOutput()
       │
       │ DecoderOutput object
       ▼
DecoderManager
       │
       │ 'decoder:output' event
       ▼
WebSocketEventBroadcaster
       │
       │ JSON message
       ▼
Subscribed WebSocket Clients
```

When `activity.enabled` is true, that same decoder output is also published as
a decode envelope into `<stateDir>/activity/activity.db` (Node 24 `node:sqlite`
with FTS5). Output types `sync`, `rates`, `stats`, `status` and `error` are
not stored. Each envelope's frequency is a frequency the decoder reports in its
payload or else the decoder's single target from its provenance binding (source,
targets, tuning trust and, for a decoder on the whole capture, the observed input
rate, which bounds an rtl_433 frequency estimate to what that decoder can hear).
Repeated receptions of a tracked entity (aircraft, ship, APRS and mesh
position, rtl_433 sensor) are merged at admission into one row per entity per
60 s carrying the latest state and a `coalesced` count
(`src/core/activity/storage/coalesce.ts`; rules in
[API.md](API.md#activity)), so the admission rate limit bites only on new
entities and events.
A row may carry its `channel` (`{ discoveryId, frequencyHz }`, the owning
scanner discovery's raster frequency): a scanner recording row gets it at the
keep, and a scanner probe's reception through the ingress `channel` lookup
(`activityProbeChannel` in `src/index.ts` over `ScannerService.probeChannel`,
memory only). The row (`src/core/activity/storage/row.ts`) stores it in the
summary and as two refs, `channelHz` (13-digit zero-padded Hz, so a frequency
range is a text range on the refs key) and `discoveryId`; the `channelHz` and
`nearHz` queries (`src/core/activity/query/read.ts`) read those refs, and an
older row without a channel matches by its own frequency (`channelMatch:
"mixed"`, [API.md](API.md#channels)).
Search, facets and cursor replay are served on `/api/activity` and
the WebSocket `activity` channel. The store is off by default. A failed open
keeps the process running and those routes answer 503 `ACTIVITY_UNAVAILABLE`.

The store opens in the background (`src/core/activity/lifecycle.ts`), started
before the scanner loads its state, so neither waits for the other. The writer
answers the open after its indexed reads; the full-table retention seed scan
runs next on the writer thread, before its first write, so the open no longer
grows with the database (5 s budget). After the seed, a store that predates it
gets the `activity_facets` covering index (`ensureFacetsIndex` in
`src/core/activity/storage/database.ts`), also on the writer thread: 1.1 s at
250,000 rows on a Mac at load average 17, up to 6.4 s at 160 to 180 (see
[PERFORMANCE.md](PERFORMANCE.md#activity-reads-2026-11-01)). Writes wait behind
it as they do behind the seed; readers are correct without it and use it from
their next read. A failed open is retried after 5 s, 15 s and 60 s, then every 5 minutes; a missing `node:sqlite` or a foreign schema is
not retried. Receptions and transmissions while the store is not open are
counted (`droppedWhileClosed`), not buffered. The writer is never opened twice,
and a timed-out writer is terminated, which frees its lock.

The scanner reads `discoveries.json` one row at a time and checks an 8 ms
deadline during validation. It trusts the saved sequence only after reaching
the end of a valid file. Restore yields every 1,024 items. The main thread
and snapshot worker use the same chunked writer. Only the main thread can
rename a synced temporary file into place. It syncs the directory before
using the new sequence for journal pruning.

### Activity presentation

Pager Activity presentation converts multimon whitespace markers (LF, CR, HT,
VT, FF, RS and US) and their raw control characters to spaces, collapses whitespace,
and strips other control markers and C0/C1 controls while preserving decoded data.
Empty function-zero pages carry a `tone only` label; they remain stored events,
with compact notice presentation in the web app. Message presentation budgets
still apply to list fields and titles.

Digital voice rows (`src/core/activity/presentation/digital-voice.ts`) are keyed
by talkgroup. D-STAR and YSF calls have none: their rows are keyed
`callsign:<MY / source>` and titled `DSTAR from N0CALL to CQCQCQ` or
`YSF from N0CALL`, with the UR and repeater calls as fields. D-STAR, YSF, dPMR
and ProVoice calls, and NXDN calls heard before their VCALL, carry 0 / 0 as
talkgroup and source placeholders, which the row omits. A P25 unit to unit call has
no talkgroup: its row reads `P25P1 to unit 7 from 9` and has no talkgroup key.

### Aircraft identity and enrichment

Two services name aircraft; `src/index.ts` wires them together.

- `AircraftEnrichmentService` (`src/services/aircraft-enrichment-service.ts`) listens to the
  `AircraftTracker` and fills `identification`: the ICAO address block, the local tar1090-db table,
  a cache in `<stateDir>/aircraft-info.sqlite` (expired rows pruned hourly, at most 100,000 rows)
  and, only while online lookups are on, adsbdb, hexdb and Planespotters. Online lookups are off by
  default; `start()` restores the saved Settings › Map choice before any lookup is admitted, and the
  switch is read again before every request, the tar1090-db download included. It also keeps
  `route.plausible` current from the aircraft's position and track, so REST and WebSocket clients
  share one verdict on a crowd-sourced route.
- `AircraftIdentityManager` (`src/core/aircraft-identity/`) keeps an in-memory registry of links
  between ICAO addresses, registrations, callsigns and flight numbers. Decoder output gives
  `observed` links (one frame carried both); every registration the enrichment service resolves
  (`identity:registration`) becomes a weaker `database` link. Only an ICAO address or a
  registration resolves to an aircraft; a registration linked to two addresses is a conflict and
  belongs to neither, in `icao` and in `entityKeys`. Links expire unless seen again.
  `GET /api/aircraft-identity/:kind/:value` serves it.

Activity rows of an aircraft (`src/core/activity/presentation/aircraft.ts`) are keyed by its ICAO
address; the web app joins datalink rows keyed by registration through the registry's
`entityKeys`.

## Decoder Integration Patterns

WaveKit supports three decoder integration patterns:

### Pattern 1: Pure Consumer

Decoder receives audio via stdin, outputs to stdout.

```
FanoutManager → stdin → [Decoder Process] → stdout → Parser
```

**Examples**: dsd-fme, multimon-ng, rtl_433

**Pros**: Simple, standard Unix pattern
**Cons**: Requires audio format conversion

### Pattern 2: Network Producer

Decoder runs as a service, exposes network output.

```
[Decoder Process] ← WaveKit connects to output port
        ↓
   TCP/UDP output
        ↓
   Parser
```

**Examples**: readsb (SBS/Beast), AIS-catcher (NMEA), direwolf (KISS)

**Pros**: Decoder manages its own input, standard output formats
**Cons**: More complex lifecycle management

### Pattern 3: External SDR Owner

Decoder controls its own SDR hardware.

```
[Decoder Process] ← controls → [RTL-SDR dongle]
        ↓
   stdout/file output
        ↓
   Parser
```

**Examples**: acarsdec, dumpvdl2

**Pros**: Decoder has full tuner control
**Cons**: Requires dedicated SDR dongle per decoder

## Configuration System

Configuration is loaded from YAML files with environment variable overrides.

**Location**: `src/config.ts`

**Loading order**:

1. `config/default.yaml` — Built-in defaults
2. `config/custom.yaml` — User overrides (optional)
3. Environment variables — `WAVEKIT_*` prefix

**Environment variable mapping**:

```
WAVEKIT_API_PORT=9000           → api.port = 9000
WAVEKIT_LOG_LEVEL=debug         → logging.level = "debug"
WAVEKIT_SOURCES_0_HOST=1.2.3.4  → sources[0].host = "1.2.3.4"
WAVEKIT_STATE_DIR=data          → stateDir = "data"
WAVEKIT_ACTIVITY__ENABLED=true  → activity.enabled = true
```

Nested activity retention and admission keys use the same `__` form
(`WAVEKIT_ACTIVITY__RETENTION__MAX_ROWS`, and the matching admission names).
The activity database is `<stateDir>/activity/activity.db` and is created only
when Activity is enabled and the store opens.

**Validation**: All configuration is validated with Zod schemas at startup.

## Error Handling

### Custom Error Classes

**Location**: `src/utils/errors.ts`

```typescript
class WaveKitError extends Error {
  constructor(message: string, public code: string, public cause?: Error)
}

class SourceConnectionError extends WaveKitError { }
class DecoderSpawnError extends WaveKitError { }
class ConfigValidationError extends WaveKitError { }
```

### Error Recovery

| Error Type               | Recovery Strategy              |
| ------------------------ | ------------------------------ |
| Source connection failed | Retry with exponential backoff |
| Source connection lost   | Auto-reconnect                 |
| Decoder process crashed  | Auto-restart with backoff      |
| Decoder parse error      | Log warning, skip line         |
| Config validation error  | Fail fast, exit                |
| Stale state lock         | Reclaim after heartbeat check  |

The station and decoder settings stores move damaged files aside before accepting
edits. Each keeps one recovery copy and removes the previous copy only once the
move succeeds. A failed move makes just that store read-only until restart.
Station identity also reports `writable: false` when the station file cannot be read.

## Logging

Structured JSON logging with Pino.

**Location**: `src/utils/logger.ts`

**Log levels**: trace, debug, info, warn, error

**Component loggers**:

```typescript
const log = createComponentLogger(parentLogger, "SourceManager")
log.info({ sourceId: "rtl-pi" }, "Connected to source")
```

**Output format**:

```json
{
	"level": 30,
	"time": 1704816225123,
	"pid": 1234,
	"hostname": "wavekit",
	"component": "SourceManager",
	"sourceId": "rtl-pi",
	"msg": "Connected to source"
}
```

## Graceful Shutdown

**Location**: `src/utils/graceful-shutdown.ts`

On SIGTERM/SIGINT:

1. Stop accepting new connections
2. Stop all decoders (SIGTERM → wait 5s → SIGKILL)
3. Close all source connections
4. Destroy all streams
5. Exit

Hooks run in reverse registration order. In `src/index.ts` that is: `audio-wiring`, `aircraft-tracking`, `resource-aggregator`, `api-server`, `scanner`, `audio-output`, `decoder-manager`, `channelizer` (only when enabled), `tuner-relay`, `digital-voice`, `live-demodulator`, `fanout-manager`, `source-manager`. The `scanner` hook runs after the API server stops taking requests and before the decoders, the channelizer, the fanout and the sources stop, so the tuner lease restore (bounded at 2 s) writes to a still-open rtl_tcp socket.

Timeout: 10 seconds, then force exit.

## Docker Architecture

### s6-overlay

WaveKit uses s6-overlay as PID 1 for proper process supervision.

**Service dependency graph**:

```
wavekit-init (oneshot)
       │
       ├── sdrpp-server (longrun, `final` and `final-sdrpp` only) ─┐
       │                               │
       └── wavekit-api (longrun) ──────┤
                                       │
                                       ▼
                                   services (bundle)
```

The supervisor, Node, SDR++ and the native WaveKit helpers retain the
container's root identity. Node owns state and passes open streams to
decoder children. The channelizer and IQ hub use private Unix sockets,
and IQ capture uses private storage. The [decoder account](DOCKER-SETUP.md#decoder-permissions)
applies to decoder processes, version probes and shell DSP stages.
DSD-FME receives an open directory descriptor. The core leaves existing folder
permissions intact. A pipeline can retain root if the decoder account cannot create
a native recording in its configured folder.

### Build Targets

| Target        | Contents                                       | Image Size |
| ------------- | ---------------------------------------------- | ---------- |
| `final-core`  | API + Decoders                                 | ~800 MB    |
| `final`       | `final-core` + SDR++ server (optional)         | ~1.5 GB    |
| `final-sdrpp` | SDR++ only                                     | ~450 MB    |
| `final-demod` | Interactive demod tools (opt-in `demod` group) | n/a        |

Targets and tags are defined in `docker/bake.hcl`; see [Docker setup](DOCKER-SETUP.md).

## Testing Strategy

### Unit Tests

- Mock child processes and network sockets
- Test individual components in isolation
- Located in `tests/unit/`

### Property-Based Tests

- Use fast-check for property-based testing
- Verify invariants across random inputs
- Located alongside unit tests

### Integration Tests

- Real processes, mock network
- Test component interactions
- Located in `tests/integration/`

### Test Fixtures

- Sample decoder output for parsing tests
- Located in `tests/mocks/fixtures/`

The IQ capture tool keeps up to two seconds of CU8 in its ring. When a capture
starts, it processes the requested history in blocks of up to 4,096 complex
samples. It converts and mixes CU8 directly into the first active filter's
history, adding at most 32 KiB per block. The mixer phase and filter history
continue across blocks, the ring wrap and the switch to live IQ.
To measure CPU time for the initial conversion, run
`cargo run --release --example iqcap_bench -- preroll` in `native/wavekit-chan`.

The offline IQ replay tool reuses the native rational polyphase FIR for decoder
clocks: 48/96/192 kHz captures can become exactly 105 kHz for VDL2, and a 192 kHz
capture can become 250 kHz for 125 kHz LoRa. Replay can emit U8 directly for these
decoders; audio consumers retain cf32. The output length is exactly
`ceil(inputSamples * outputRate / inputRate)`, without a filter tail. Capture at
192 kHz scales the narrow passband by four, capped at 150 kHz (125 kHz plus two
12.5 kHz guards), leaving a 42 kHz capture-filter transition. Its ready event must
acknowledge this wider passband before the core requests that rate.

The IQ replay CLI normalizes CU8 output by its largest absolute I/Q component:
gain = min(256, 10^(-6/20) / peak), leaving 6 dB headroom. All-zero or non-finite
input uses unity gain. CF32 output retains its original level. The rational
resampler checks its Kaiser length before allocation and caps the prototype,
including verification growth, at 131071 taps (131071 × 4 = 524284 bytes of f32
coefficients). A request beyond this cap fails with a tap-limit error.

### Wireless M-Bus activity

rtl_433 signal output with model `Wireless-MBus` is presented as protocol
`wmbus` in the sensors category, with mode, manufacturer and meter type fields.
The existing sensor entity key is retained. Activity frequency provenance uses
rtl_433's `freq` in MHz, or the midpoint `(freq1 + freq2) / 2` for FSK, validated
against the decoder's actual input centre and rate before conversion to Hz.
The mapper does not infer a frequency from a model name. See
[Wireless M-Bus setup](DECODER-GUIDE.md#wireless-m-bus-meters-86895-mhz).
