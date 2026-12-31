# Digital Voice Audio

WaveKit turns the voice that dsd-fme decodes (AMBE+2 / IMBE through mbelib) into
a continuous audio stream with per-call metadata, the same way live analog audio
works ([ROADMAP §5b](ROADMAP.md#5b-digital-voice-audio)).

| Protocol                            | dsd-fme mode                       | Status                                                                                                       |
| ----------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| DMR (MS/direct and BS/repeater)     | `auto`, `dmr`                      | Target protocol. Call metadata verified over the air on 2026-10-09; voice audio over the air still to verify |
| YSF                                 | `auto`, `ysf`                      | Voice datagrams verified on the SDRangel fixture (format spike below)                                        |
| P25 phase 1, D-STAR, NXDN, ProVoice | `p25`, `dstar`, `nxdn`, `provoice` | Unverified until fixture or over-the-air proof                                                               |
| dPMR                                | `dpmr` (dsd-fme `-fm`)              | Call metadata only. The decoder cannot confirm clear voice for playback or recording.                         |

Encrypted calls are never decrypted: WaveKit passes no key options (`-1`, `-2`,
`-H`, `-S`, and so on). They give silence plus `encrypted: true`.

## Using it

Digital voice is on by default (`digitalVoice.enabled: true`, the single
constant `DIGITAL_VOICE_ENABLED_DEFAULT` in `src/config.ts`). Every dsd-fme
decoder whose options leave `output` unset streams voice:

```bash
ffplay -nodisp -fflags nobuffer -flags low_delay http://localhost:8082/stream.wav
# or raw PCM
curl -s http://localhost:8082/stream | ffplay -f s16le -ar 8000 -ch_layout mono -i -
# Lowest latency (verified 2026-10-09: near-instant vs ~5 s with ffplay)
curl -sN http://localhost:8082/stream | play -q --buffer 512 -t raw -r 8000 -e signed -b 16 -c 1 -
```

The [API Host and Origin checks](API.md#cors) also apply to these streams. Players such as ffplay can omit the Origin header in legacy mode.

| Endpoint (port `digitalVoice.httpPort`, default 8082) | Serves                                              |
| ----------------------------------------------------- | --------------------------------------------------- |
| `/stream`, `/stream.wav`                              | the first dsd-fme decoder in config order           |
| `/decoders/<id>/stream`, `/decoders/<id>/stream.wav`  | one dsd-fme decoder (URL-encoded id)                |
| `GET /api/digital-voice/status` (API port)            | format, per-decoder counters, current and last call |
| `POST /api/digital-voice/start` / `stop` (API port)   | stream server control                               |
| WebSocket channel `digital-voice`                     | `digital-voice:call`, `digital-voice:status`        |

The stream format is mono s16le at 8000 Hz for the stream's whole life, so
clients are never disconnected between calls. Static facts travel in the HTTP
headers (`X-Audio-Format`, `X-Sample-Rate`, `X-Channels`); call metadata travels
on REST and WebSocket only, with no in-band framing.

Why a separate port with per-decoder paths: the live analog server is tied to one
CSDR pipeline and disconnects clients when its rate changes. The digital voice
rate never changes, and there can be several dsd-fme decoders (one per channel
offset), so each gets its own path, and `/stream` stays the short name for the
usual single-decoder setup. Both servers share `src/core/audio-stream-server.ts`
(client registry, about one second of drop-oldest queue per client, 30 s stall
disconnect, stream and WAV headers).

### Configuration

```yaml
digitalVoice:
  enabled: true # DIGITAL_VOICE_ENABLED_DEFAULT
  httpPort: 8082
  voiceSlot: "both" # 1 | 2 | "both" -> dsd-fme -V 1|2|3
  jitterBufferMs: 400 # voice buffered (or waited for) before a burst plays
  maxBufferMs: 1000 # bound per stream; the oldest voice is dropped beyond it
  recordCalls: # see "Call recordings" below
    enabled: true
    # dir: /data/dv-calls # default <stateDir>/recordings/dv-calls
    minVoiceMs: 200
    maxCallMs: 300000
    retentionBytes: 2147483648 # 2 GiB
    retentionDays: 7
```

Environment overrides follow the usual convention:
`WAVEKIT_DIGITAL_VOICE__ENABLED=false`, `WAVEKIT_DIGITAL_VOICE__HTTP_PORT=8082`,
`WAVEKIT_DIGITAL_VOICE__VOICE_SLOT=1`.

Per-decoder dsd-fme options:

| Option                                                                  | Effect                                                                                                                                                                  |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `output` unset                                                          | Stream to the digital voice stream (dsd-fme `-o udp:127.0.0.1:<ephemeral port>`)                                                                                        |
| `output: "null"`                                                        | Call metadata only (opt out)                                                                                                                                            |
| `output: "udp"` + `udpHost` + `udpPort`                                 | Send voice to your own listener (not the stream)                                                                                                                        |
| `output: "wav"` + `wavDir`                                              | Native WAV files in explicit non-DMR modes only, no live audio                                                                             |
| `voiceSlot`                                                             | Overrides `digitalVoice.voiceSlot` for this decoder                                                                                                                     |
| `enablePerCallRecording`, `perCallRecordingDir`                         | Native WAVs alongside the stream in explicit non-DMR modes only, default off                                                                                                         |
| `perCallRecordingMaxTotalMb` (512), `perCallRecordingMaxAgeHours` (168) | Retention: expired files are deleted, then the oldest until the total fits; files written in the last 10 s are kept. Runs at start and 2 s after each call              |
| `receiveFilter` (true)                                                  | Filter the discriminator output before dsd-fme, per mode ([DECODER-GUIDE](DECODER-GUIDE.md#dsd-fme-receive-filter)); `false` feeds it unfiltered                        |
| `carrierCorrection` (true)                                              | Correct a carrier frequency error of up to 2 kHz in the channelizer while a carrier is present ([DECODER-GUIDE](DECODER-GUIDE.md#dsd-fme-carrier-frequency-correction)) |
| `extraArgs`                                                             | WaveKit reserves `-f`, `-o`, `-y`, `-7` and `-P`, including in short option groups. Values such as `-g7` and `-GParis.csv` pass through.                                |

**Upgrading with `auto` or `dmr`** stops new native per-call WAVs.
In either mode, `enablePerCallRecording` writes no files and `output: wav`
gives metadata only. This also applies to [scanner probes](engineering/scanner-rules.md#digital-voice-recordings).
Leave output unset to record clear calls from the [voice stream](#call-recordings).
Back up wanted audio before starting the new version. Native retention still
runs on configured folders, even when the decoder writes no new WAVs.

Relative recording directories are resolved to absolute paths. Native retention matches
`<YYYYMMDD>_<HHMMSS>_<5 digits>_<fields>_TGT_<tgt>_SRC_<src>.wav`
(including padded names without a call type) and the in-progress
`TEMP_<YYYYMMDD>_<HHMMSS>_<4 hex>.wav` that a crash leaves behind.
Other WAV files in the directory are never touched.

Only decoders configured at startup are routed (the API cannot create decoders).
`digitalVoice.enabled: false` keeps dsd-fme on `-o null`, and `POST
/api/digital-voice/start` then answers 409.

## Call recordings

WaveKit records clear digital calls by default, even with no listener. Leave
the decoder output unset to use it in `auto` or a single protocol mode.
Each activity placement has a separate audio socket and stream. Its calls
use the parent decoder in Activity. An in-place retune keeps the decoder
running. The recorder discards the unfinished call and counts it under
`lost.noEnd` before recording calls on the new frequency.
Open **Recordings** or play the recording from the call end in **Activity**.
Stopping the HTTP stream leaves recording on. The
[status route](API.md#get-apidigital-voicestatus) reports saved and lost
calls. Set `digitalVoice.recordCalls.enabled: false` to turn off app recordings.
A decoder with a custom UDP destination sends no samples to the app.
Turn off **Record calls** to keep a scanner job's probes live without saving
their calls. Identify probes also respect their recording setting. Skipped
calls appear under `recordings.lost.off` without a warning.

- WaveKit writes one 8 kHz mono PCM file per decoded call and slot. It waits for
  both the voice end and the decoder's final clear verdict before writing
  any samples. DMR requires a checked link control for that call, settled
  by a clean sync. P25 phase 1 and NXDN require their own positive clear
  print. D-STAR and YSF have no privacy field and require an explicit
  unencrypted verdict. Other protocols stay unrecorded.
- Recordings and Activity show the channel when WaveKit parsed the first
  line of the call. A later tune cannot change it. If the decoder held that
  first line across a retune, the new channel can appear for earlier audio.
  A move that interrupts capture can still prevent the call from being saved.
  The start time is the decoder's
  first call event, which can precede the first saved packet. Playback length
  counts the samples actually saved.
  Older recordings use their exact Activity link when available. Missing
  frequencies stay blank. WaveKit never infers a channel from the filename,
  a nearby call or the receiver's current tuning.
- Encrypted calls, missing final verdicts and restarts leave no file. Audio before
  the call announcement and copies on both stereo channels with two
  possible owners are skipped. The socket identifies the decoder. UDP
  carries no call id or timestamp, so WaveKit cannot detect every delayed
  packet. It rejects a call if the last audio arrives more than 2 seconds
  after the reported end, the first packet predates the reported start by
  more than 2 seconds, or the two end events are over 2 seconds apart
  after excluding time the decoder spent checking the trailer.
  Within that limit, it still removes every packet received after the
  reported end. For explicit DMR ends it excludes the final 360 ms
  because a terminator can arrive one superframe late. It never gives
  the uncertain tail to the next caller.
- When a DMR, P25 phase 1 or NXDN call ends with a release message,
  WaveKit checks the lines that follow it before saving or linking the
  recording. A protection indication or a decoder interruption during
  this check prevents replay. The check leaves the live stream and the
  original end time unchanged.
- The default minimum is 200 ms of nonzero samples (`minVoiceMs`).
  The default cap is 5 minutes (`maxCallMs`). WaveKit holds up to 64 MiB
  across calls. A file cut by either limit has `_C.` in its name instead
  of `_V.` and still requires final clearance. If no space is available
  for a block, a call without enough samples cannot be saved.
- Files live in `<stateDir>/recordings/dv-calls` unless you set `dir`.
  The directory must be separate from every decoder's native WAV folder.
  WaveKit rejects identical or nested paths at startup.
  Retention defaults to 2 GiB and 7 days. WaveKit checks age hourly, even
  with no calls. Kept recordings count toward the
  limit and stay protected. New calls require 512 MiB of free disk space.
  WaveKit checks again before writing if the last reading is a minute old.
  Playback requires a matching clear Activity row or a Keep made while
  that link was valid. A replacement WAV with different audio fails the
  file check.
- Native D-STAR and YSF playback requires a clear Activity link or a
  Keep with a saved clearance proof. A version 1 Keep alone still protects
  the file from pruning but cannot authorize playback.
  WaveKit no longer attaches new native files by their names and times.
  With `output: wav` in those two modes, a private socket supplies the app
  recorder without adding a live stream. Native WAVs remain separate.
  Older app files without a call binding stay hidden.

Before upgrading, stop the core and copy the full state and all recording
directories, even if the state format is unchanged. An older core can
remove Activity links for new calls during its regular catalogue sweeps.
Without a Keep, those calls can stay unplayable even after upgrading again.
For rollback, use the pre-upgrade copy and preserve the newer state separately.

### Known recording limits

- If the decoder misses a DMR terminator, the end time it infers can
  include the next caller on the same slot. In one synthetic trace this
  amounts to 60 ms. WaveKit keeps the last 360 ms on timeout because
  cutting every timeout would also remove speech from ordinary calls.
  YSF can include the start of the next caller when both the previous
  terminator and the new header are missing.
- If another service occupies the digital voice HTTP port, a new scanner
  probe can fail before decoding begins. Its calls never reach the counters.
  Existing voice sockets can keep recording with the HTTP stream stopped.
- Auto listening can play the primary frequency while a secondary one is
  selected because coverage is shared under the parent decoder.
- A 128-character decoder ID can produce a call ID longer than the 128-character
  limit. The recorder drops that call before counting it. Use a shorter ID.
- Keep WAV directories separate even when recording is disabled. Startup
  checks configured `wavDir` paths even if the decoder will not use them.
  In Docker, give native WAVs a dedicated folder away from shared state.
  Existing folders keep their permissions. See [Decoder permissions](DOCKER-SETUP.md#decoder-permissions).
- Leave Activity enabled for replay. With Activity off, files can count as
  saved without a playable link.
- Legacy native links cannot distinguish two files with the same name in
  different folders or detect a file replaced in place. If you run an older
  version, restore your pre-downgrade state backup when upgrading again to
  recover Activity links to surviving WAVs.

## How it works

```
dsd-fme -o udp:127.0.0.1:P  --UDP (bursty, 20 ms datagrams)-->  socket (SO_RCVBUF 32 KiB)
   --> validate + mix to mono --> PacedPcmStream (jitter buffer, bounded)
   --> 20 ms timer: exact 8000 samples/s, silence when empty --> HTTP clients
dsd-fme stderr --> call_start / call_end + "voice-call" event --> call state
```

- **Pacing**: a 20 ms timer emits exactly `8000 * elapsed` samples, tracked
  against its start time so it never drifts. After an event-loop stall of more
  than 1 s it resynchronises instead of bursting. The timer runs only while the
  stream has a client; with no client, the recorder still receives datagrams.
- **Jitter buffer**: after silence, a burst plays once `jitterBufferMs` of voice
  is queued or the first datagram has waited that long. Beyond `maxBufferMs` the
  oldest voice is dropped (`droppedSamples`). `underruns` counts the times the
  buffer ran dry inside a tick during an active call: gaps in a call's audio.
  The clock is monotonic (`performance.now()`), so a wall-clock step such as an
  NTP correction cannot stall or burst the output.
- **Mixing**: in auto and DMR modes datagrams are stereo, slot 1 left and
  slot 2 right. dsd-fme copies a lone active slot to both channels and
  zero-fills a muted one. Per datagram, identical channels pass through once;
  otherwise the channels are summed and clamped. Each slot therefore keeps its
  own level when the other slot joins or leaves (averaging would drop it 6 dB);
  the cost is that two loud simultaneous calls can clip. Per-slot streams are
  deferred; use `voiceSlot` to pick one. A frame-aligned datagram of an
  unexpected size (not a multiple of 640 bytes in stereo, 320 in mono) is
  played but logged once: it means the mode or output format was overridden.
- **Call state**: the decoder's `call_start` / `call_end` stay authoritative.
  dsd-fme publishes a `voice-call` event when each of them is produced; a
  `call_end` output held for its recording file can follow it by up to 500 ms
  (`DSD_FME_WAV_END_WAIT_MS`). It also publishes one when a running call turns
  out encrypted or learns it is clear. The stream maps these to `digital-voice:call` (`decoderId`, `callId`,
  `protocol`, `talkgroup`, `source`, `slot`, `encrypted`, `encryptionKnown`,
  `active`, `startedAt`, `endedAt`).
- **Encryption not known yet**: a DMR call starts on its voice frames,
  before its link control says whether it is encrypted, and a P25, NXDN, dPMR
  or ProVoice call starts before its own positive clear print
  ([DECODER-GUIDE.md](DECODER-GUIDE.md), call lifecycle); either carries
  `encryptionKnown: false` until it is known (absent means known: D-STAR and
  YSF). Such a call is not
  clear: the auto route (`/auto`) admits none of its voice while the field is
  present and not `true`, and admits it once the call is known clear. A scanner
  probe records such a call as encrypted, never as a clear recording. Noise
  syncs that start a DMR call leave it unknown, so it stays muted.
- **Every DMR call is published**: whether a call is clear or encrypted sets
  only `encrypted`, `encryptionKnown` and its recording, never whether its
  `call_start` / `call_end` (with talkgroup, source, slot and times) exist. An
  over whose voice dsd-fme did not decode but whose terminator link control it
  did (a weak repeater, or a capture that opens on a transmission's end) is
  still a call, with `encryptionKnown: false`; a repeater's hang train after a
  call is that call, not new ones. One over is one call, and each separate
  over is its own:
  - A call known only from its terminator train runs from the train's first
    checked link control to its last one of the same talkgroup and source;
    another talker's link controls never extend it.
  - A direct (MS/DM) radio has no hang: its train lasts while copies follow
    each other within 700 ms (one 360 ms superframe plus one 340 ms line
    clump). The same talker's terminators after a longer pause are its next
    over, and another talker's single checked copy on a clean sync is that
    talker's call.
  - On a repeater, another talker inside a train needs two agreeing copies
    within 700 ms; the call starts at the first one. A slot that prints two
    checked idle bursts in a row has ended its train: the same talker's
    terminators after that are a new over.
  - A train link control after a terminator sync that printed an error starts
    nothing on its own; a second agreeing copy within 700 ms starts the call
    from the first.
  - A call that started on its voice frames alone and whose terminator's own
    link control failed its check still takes its talkgroup and source from the
    terminator's next checked copy.
  - A privacy print (an encrypted link control, a PI burst, an ALG or KEY ID
    print) is never the evidence that announces an unnamed call: such a call
    is announced on its frames' own evidence (a run of syncs) or a link
    control naming it, so removing every privacy print changes no call.
- **Hold on the stream**: the digital voice stream (`/stream`,
  `/decoders/<id>/stream`) does not mute the head of such a call; it holds it.
  Its voice waits in a per-slot ring (slot 1, slot 2, and a whole-datagram
  lane for mono modes or a call whose slot is unknown) of at most 2000 ms
  (`VOICE_HOLD_MAX_MS`: the worst direct-mode first link control, about 1.5 s,
  rounded up; 2 s x 8000 Hz x 2 bytes = 32 000 bytes per lane). Once the call is
  known clear the held voice plays first and the rest of the over follows it
  in order, with no gap, so **the stream then runs late by up to 2 s** (plus
  `jitterBufferMs`) until the over ends; the lag shrinks in silence after it.
  If the call turns out encrypted, ends while still unknown, is replaced on its
  slot, moves from an unknown slot to a known one, or the decoder restarts, the
  held voice is discarded and never played. A call corrected to encrypted after
  it was known clear drops what of it is still queued (its released voice and
  the live voice behind it), counted in `discardedMs`. Voice that arrives live
  behind a released backlog is not proven to belong to the call it follows
  (dsd-fme may already carry the next over): when an encrypted or not-yet-known
  call starts, that unannounced live voice is dropped, counted in
  `voiceHold.discardedMs` (the new call's own slot holds it instead when the call
  is not known yet), and only released voice of calls known clear keeps playing.
  Released voice itself is only proven its call's once one dsd-fme line clump
  (340 ms) has passed since the release: the hold cannot tell where one call's
  voice ends and the next begins, and dsd-fme's lines arrive in clumps, so a
  call that is known clear, ends and is followed by an encrypted or
  not-yet-known call within one clump may have held the next call's early
  voice as its own. A restricted call starting within that window drops (or,
  when not known yet, holds) what of the released voice has not played yet; a
  clear call starting then loses nothing. The window covers one clump, not a
  late announcement: an encrypted call announced a clump or more after its
  first voice (an unnamed or late-entry over) can still play that early voice,
  as it would without a hold. `discardedMs` counts voiced samples
  only (silence is not lost voice). Beyond 2 s the oldest held voice is dropped.
  The hold starts at the call's `call_start`, which for a call started on its
  voice frames alone comes after the evidence that it is an over (dsd-fme
  announces it on the line that completes it). The call's voice still queued
  for playback at that moment (up to `jitterBufferMs`) moves into its hold, in
  order, so a clear over loses nothing; the other slot's queued voice keeps
  playing. What already played before the announce, at most the evidence span
  less the jitter buffer, is not taken back: a late-entry encrypted call can
  be heard for that window, as without a hold. Held voice is kept only while the stream has a listener. Each
  decoder's status reports `voiceHold` (cumulative `heldMs`, `releasedMs`,
  `discardedMs`, `overflowDroppedMs`, and the current lag `bufferedMs`); held
  voice is not counted in `encryptedDatagramsDropped`. The auto route and other
  voice taps are unchanged: they never get held voice, only live frames with
  the unknown slot muted.
- **Two DMR slots at once**: each slot keeps its own call. On the stream a slot
  is muted while its own call is encrypted and held while it is not known yet,
  so a clear call on the other slot keeps playing live; one voice copied to
  both channels while both slots are not clear is discarded (it cannot be told
  apart), and the end of one slot never clears the other. The auto route and
  other voice taps get the most restrictive active call (encrypted first, then
  not known, else the newest clear one), so they admit voice only while every
  active slot is clear.
- **Encryption**: DMR from the voice link control line, where `dmr_flco.c`
  appends `Encrypted ` after `TGT=… SRC=…` (only on a line with TGT/SRC, so
  `Slot N - Encrypted PDU` data bursts do not count), or from a non-zero
  `ALG ID: %02X;` in the PI header or late entry (`dmr_pi.c`, `dmr_le.c`; no
  `0x`). `SVC=0x..` is also parsed but only appears with `-Z`, which is not
  passed. P25 from `ALG ID` (0x80 means clear). While the current call is
  encrypted, queued voice is cleared; in stereo only that call's slot channel is
  silenced, so a clear call on the other slot keeps playing (a datagram whose
  channels are identical is silenced whole), and in mono or with the slot
  unknown whole datagrams are discarded. dsd-fme also mutes encrypted voice by
  default (it zero-fills the encrypted slot).
- **DMR privacy over-mutes, on purpose**: a DMR privacy print (an
  `Encrypted` link control, a non-zero `ALG ID`) mutes more than its own call,
  failing closed. It taints its slot until the slot falls silent for longer
  than the call timeout (or the decoder restarts), and the taint only widens:
  - a privacy print that names no talkgroup and source (a PI burst's `ALG ID`)
    mutes every later call on that slot, clear ones included, for as long as
    the slot keeps carrier (idle bursts count);
  - a privacy print that names a talkgroup and source also mutes a later clear
    call of the same talkgroup and source within that hang time;
  - a privacy link control whose ids are not plausible DMR ids names nothing,
    so it mutes every later call on the slot, as a keyless print does;
  - a slot whose taint names more than 256 talkgroup/source pairs mutes every
    later call on it;
  - a privacy print after a repeater sync with no slot bracket mutes both
    slots, since the slot it prints may be stale.

## Spike: dsd-fme UDP format (2026-10-09)

The `-o udp` payload is undocumented, so it was measured on the pinned build
(dsd-fme `ed1d1d6`, mbelib 1.3.0) in a throwaway
`docker run --rm --network none wavekit:local-core` container.

**Method.** The SDRangel YSF fixture (`fixtures/raw/sdrangel_dsd`, s16le IQ at
75 kHz, about 16 s) was fed in real time by a throttled reader (300 000 B/s in
20 ms ticks), through the same stages the core uses: `csdr convert -i s16 -o float
| csdr fmdemod | csdr gain 2 | csdr limit | csdr convert -i float -o s16 | sox ...
-t wav -r 48000 - | dsd-fme -i /dev/stdin -o udp:127.0.0.1:23456`. A Node UDP
listener in the same container recorded each datagram's arrival time and payload.

**Results.**

|               | `-fa` (auto)                                                                                                   | `-fy` (YSF only)        |
| ------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------- |
| Datagram size | 640 bytes, always                                                                                              | 320 bytes, always       |
| Payload       | s16le stereo, 160 frames, L == R                                                                               | s16le mono, 160 samples |
| Rate          | 8000 Hz: 355 datagrams x 20 ms = 7.10 s of audio over a 7.20 s burst span (31 549 B/s stereo, 15 785 B/s mono) | same                    |
| Cadence       | bursts: median gap 1.1 ms inside a burst, p99 209 ms, max 211 ms between bursts                                | p50 1.3 ms, p99 210 ms  |
| Between calls | nothing is sent                                                                                                | nothing is sent         |

The first 5 datagrams of a call were all zero. Trimmed captures are in
`tests/mocks/fixtures/dsd-fme/udp-ysf-auto-stereo.{bin,txt}` (75 datagrams) and
`udp-ysf-mono.{bin,txt}` (50 datagrams).

**Slot behaviour** (from the pinned source, `dsd_audio2.c` and `dsd_main.c`;
there is no DMR IQ fixture yet): `-fa`, `-fs` (DMR) and `-ft` set 2 output
channels at 8000 Hz, and `-f1`, `-fy`, `-fd`, `-fn`, `-fi`, `-fm`, `-fp` set 1.
The UDP option changes neither. DMR audio goes through `playSynthesizedVoiceSS3`:
three 640-byte stereo writes per 60 ms burst, slot 1 left and slot 2 right. When
only one slot is enabled the active slot is copied to both channels; a muted slot
is zero-filled, and nothing is sent when both slots are muted. `-V` sets
`slot1_on` / `slot2_on` (default both). If dsd-fme cannot open the UDP socket it
falls back to PulseAudio; on loopback that cannot happen in practice.

**End to end** (same container, real dsd-fme with the arguments the decoder
builds, `-i /dev/stdin -fa -o udp:127.0.0.1:<port> -V 3`, into
`DigitalVoiceService`, read back from `/stream.wav`): 22.6 s of stream at exactly
16 000 B/s, 355 datagrams received, 0 rejected, 0 dropped, and all 7.1 s of
decoded voice played. Whether the voice played without gaps depended on the
jitter target (the stream compared byte for byte with the received datagrams):

| `jitterBufferMs` | Voice contiguous                      | Underruns (1 = the call's end) |
| ---------------- | ------------------------------------- | ------------------------------ |
| 100              | no                                    | 6                              |
| 250 (two runs)   | no: one 40 ms gap 0.5 s into the call | 2, 2                           |
| 400              | yes                                   | 1                              |
| 500              | yes                                   | 1                              |

The default is therefore 400 ms. DMR sends a 60 ms burst per voice frame and
may tolerate less; tune it with the `underruns` status counter once DMR voice
has been measured over the air. The 250 ms capture is in
`output/voice-test-20261009/digital-voice-e2e-ysf.wav` (not in git).

### CPU cost

dsd-fme CPU was measured in the same container: utime + stime from
`/proc/<pid>/stat` between t = 2 s and the end of a 64 s real-time loop of the
fixture (about 27 s of decoded voice per run), alternating runs on the shared,
loaded Mac (load average about 6 on 8 cores).

| Run         | `-o null`          | `-o udp`      |
| ----------- | ------------------ | ------------- |
| `-fa` run 1 | 4.03 % of one core | 4.21 %        |
| `-fa` run 2 | 3.80 %             | 4.01 %        |
| `-fy`       | 4.26 %             | 4.17 %        |
| Peak RSS    | 17.6-17.9 MiB      | 17.7-18.2 MiB |

`-o udp` costs about +0.2 percentage points of one core in auto mode, within run
to run noise for YSF: the equal cost shows dsd-fme synthesises voice with `-o null` too, so the extra
work is one `sendto` per 20 ms.

On the Node side (in-process benchmark, 10 s per phase, same loaded Mac; the
figures include the benchmark's own UDP sender and HTTP reader): about 2.7 % of
one core for one listener and silence, 4.5 % for one listener and continuous
voice, and 1.9 % with continuous voice and no listener (mostly the sender: with
no listener the stream runs no timer). These are upper bounds; on an idle host
they will be lower.

## Call duration vs event timing (2026-10-09 anomaly)

Over the air (run 5), a DMR call reported `duration` 7252 ms although its
`call_start` and `call_end` events arrived about 11.0 s apart. That call ended by
the fallback timeout (`flags.timeout: true` in the captured event; the acceptance
note said otherwise). The parser was behaving as designed: `duration` runs from
the call's first decoded line to its last, and the end is only known
`callTimeoutMs` (4 s) after the last line. Separately, `call_start` is published
100-600 ms after the first line, once metadata has accumulated: 7.25 s - ~0.3 s + ~4.06 s
≈ 11.0 s.

To make this checkable, both events now carry `startedAt` (and `call_end`
carries `endedAt`) with `duration == endedAt - startedAt` exactly. The digital
voice call state uses the same values. The open question is why the terminator
was missed on that call (signal at the end of the PTT); it is a decode issue,
not a parser one.

## Chopped DMR voice: no DC blocker before dsd-fme (2026-10-09)

Over the air (runs 8 and 9) the decoded DMR voice was "robotic": about 20 % of
it was exact silence, as runs of 25-30 ms about six times a second (muted
AMBE frames). Call metadata still decoded, so it went unnoticed.

**Cause.** dsd-fme's input chain ran `csdr fmdemod | csdr dcblock | csdr gain 2
| csdr limit`. A DMR handheld (MS/direct mode) transmits in TDMA bursts: 30 ms
on, 30 ms off. Between bursts the discriminator follows the receiver's own DC
spike, which `offsetHz` moves to -6 kHz, still inside the channel filter. On
run 8 the idle level is -5997 Hz and the burst level -463 Hz, so every burst
starts with a step of about 5.5 kHz. `csdr dcblock` (R = 0.998, time constant
about 10 ms at 47.6 kHz) turns that step into a transient. Over the first 10 ms
of each burst the baseline is off by a median 2.42 times the 4FSK decision
half-spacing (648 Hz); without the DC blocker it is off by 0.27 times. The eye
was closed at the start of all 373 bursts with the blocker and open at the
start of 99 % without it. dsd-fme already tracks the symbol levels per burst,
so the blocker only did harm. The pre-34f56e1 decimation filter
(`firdecimate 43 0.05`) shows the same failure (2.27 times the half-spacing),
so the channel-matched filter was not the cause. Varying `gain` (0.5-5) or
removing `limit` made no difference.

**Fix.** The dsd-fme chain no longer has `csdr dcblock`
(`skipDcBlock: true`).

| run 8, two PTTs, exact core chain          | before (dcblock) | after |
| ------------------------------------------ | ---------------- | ----- |
| Muted voice (exact zeros)                  | 20.5 %           | 1.1 % |
| Gaps of 15 ms or more                      | 134              | 4     |
| dsd-fme AMBE errors ("Total audio errors") | 2460             | 86    |
| FEC ERR lines                              | 56               | 6     |
| Link control lines decoded (TGT/SRC)       | 35               | 62    |
| CRC errors                                 | 0                | 0     |

The decoded voice is in `output/voice-test-20261009/run8-decoded-before.wav`
and `run8-decoded-fixed.wav` (not in git). The run 9 taps were recorded after
the DC blocker, so their damage cannot be undone: decoding them at other gains
does not help (0.5x: 21.0 % muted; 4x: worse).

**Regression check.** `scripts/dsd-fme-voice-ab.mjs` runs the real dsd-fme in
the core image on a committed 13 s discriminator capture of one run 8 PTT
(`tests/mocks/fixtures/dsd-fme/run8-dmr-tx2-fmdemod.s16`, 1.2 MB). It applies
the rest of the chain and requires: an identical decode with `-o null`,
`-o udp -V 3` and `-o udp`; less than 5 % muted voice; fewer than 300 AMBE
errors. Current chain: 0.7 % muted, 6 AMBE errors. The old chain fails it
(20.3 %, 1262). A unit test keeps the script's chain equal to the decoder's.

```bash
docker run --rm --network none --entrypoint node -v "$PWD:/w:ro" \
  wavekit:local-core /w/scripts/dsd-fme-voice-ab.mjs
```

**IQ mode (core channelizer).** With `--iq` the same check is fed from a cu8
capture instead of the discriminator output (`scripts/dsd-fme-voice-iq.mjs`):

```bash
docker run --rm --network none --entrypoint node -v "$PWD:/w:ro" \
  wavekit:local-core /w/scripts/dsd-fme-voice-ab.mjs \
  --iq <capture.cu8> --rate <fs> --offset <hz> --front csdr|chan \
  [--chan-bin wavekit-chan] [--unpaced] [--no-afc]
```

`--offset` is the signal's offset from the capture centre (run 8: 6000).
`--front csdr` runs the decoder's raw front (convert, shift, matched
firdecimate, fmdemod, then the back chain). `--front chan` runs the csdr front
first as the reference, then `wavekit-chan` (one 48 kHz cf32 channel at
capture centre + offset, 12 500 / 6 250 Hz with the carrier frequency
correction, as the channelised decoder requests it; `--no-afc` leaves the
correction out) into fmdemod and the back chain. Both fronts run the three-way
check above. The chan front must also decode the same TGT/SRC lines as the
csdr front, and its AMBE errors must not exceed max(1.25 x csdr, csdr + 20).
That tolerance is provisional until the user confirms it. The chan front feeds
the capture at real time (2 bytes per sample, `--unpaced` to disable) and fails
on any discontinuity, on a channel closed before `input-eof`, or on an
`input-eof` that does not count every fed byte.

The `-o udp` A/B regression suspected on 2026-10-09 (runs 6 and 7) was ruled
out: offline, every input path decoded identically with voice on and off, and
the run 9 live A/B on a clean channel matched exactly. Run 7 had co-channel
analog interference.

## Limits and follow-ups

- DMR voice audio has not yet been heard over the air: acceptance with the lab
  handheld is next (intelligible voice, call not split while PTT is held).
- No DMR IQ fixture: slot interleaving comes from the dsd-fme source, not from a
  capture. A two-slot repeater capture would verify the mixing.
- One mixed mono stream per decoder; per-slot and per-talkgroup selection beyond
  `voiceSlot` is deferred.
- Latency: `jitterBufferMs` (400 ms) adds to the existing pipeline latency (see
  the live audio latency item in the roadmap).
- The core channelizer plan rewrites dsd-fme's input stages; this feature only
  touched dsd-fme's output arguments, call state and the new audio path.

## Decoder diagnostics and live analog activity

Decoder status includes `rateHistory`: fifteen one-minute message-count buckets,
oldest first, including the current partial minute. Empty minutes are zero. This
is a bounded wall-clock history, independent of audio or RF calibration.

`GET /api/decoders/:id/log?lines=200` returns the newest captured stdout/stderr
lines (1–500 requested). Each decoder retains at most 500 lines, with long lines
capped. These are **raw decoder output**, which may contain receiver/decoded data;
configuration environment variables are not added to the tail. Access follows
the ordinary API admission rules. Unknown decoder IDs return 404.

Live analog audio exposes measured channel-power levels and gate changes for
operator activity. `manual` squelch keeps the existing negative dBFS threshold
(`0` disables gating). `auto` uses a constant-memory lower-envelope estimate of
the same pre-demodulation channel power plus `autoMarginDb` (0–40 dB, default 6).
The estimate follows lower power immediately and rises by at most 1 dB/s while
closed or 0.4 dB/s while open, using 10 ms blocks of stream time. The slower open
rise keeps a signal 20 dB above a stable floor open for at least 20 s, while a
sustained 20 dB noise step closes within 60 s with the default 6 dB margin. Long
continuous signals can eventually be absorbed into the estimate. Pipeline rebuilds,
source capability changes (including retained-pipeline retunes), and squelch mode
changes reset the floor. It is not a measured receiver noise calibration. A signal already present
when auto mode starts can be included in its initial floor estimate. `noise`
squelch is not offered because there is no discriminator-noise measurement here.
Threshold, mode and margin updates keep the running CSDR processes and streams.
Levels are published at 10 Hz; before
the first complete IQ block its power/floor values are null. Gate changes are
reported immediately, and stopped/failed pipelines report inactive audio. Levels are
published on the `live-audio` WebSocket channel as `live-audio:level`; `squelchMode`
and `autoMarginDb` are also accepted in the `liveDemod` YAML section.
