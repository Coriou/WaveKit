# Mock API

Serves the canvas's mock data over the core's real routes so the web app runs without a receiver.
Start it with `pnpm --filter @wavekit/web mock`, then `pnpm --filter @wavekit/web dev`.

- API and `/ws` on `127.0.0.1:3101` (`WAVEKIT_MOCK_PORT`, `WAVEKIT_MOCK_HOST`); synthetic live
  audio on port + 1 (`WAVEKIT_MOCK_AUDIO_PORT`, advertised as `WAVEKIT_MOCK_AUDIO_ORIGIN`,
  default `http://localhost:3102`) at `/stream.wav` and `/stream`.
- Load tests: `WAVEKIT_MOCK_LOAD=<n>` multiplies the fleets (aircraft, vessels, APRS, mesh) by `n`
  with seeded copies, and the decoder message rate by `n` (`load` in `buildMockServer()`).
  `WAVEKIT_MOCK_ADSB_RATE=<r>` sends `r` `aircraft:update` per aircraft per second (`adsbRate`),
  a load test of the web app's own limit: the core itself sends at most one per aircraft per
  second, with the trail as `trackAppend` deltas.
- Aircraft details: AFR1234 (photo, route CDG → JFK, airline), HOP47MJ (route BES → ORY, no photo)
  and FNY03 (military flag) carry the core's enrichment fields; the photos are drawn inline SVG,
  so the mock never reaches Planespotters. Two fictional cases test the Map's selection card: WKA77
  (ICAO `3AFFE7`, enriched, squawk 7700 with emergency `general`, descending) and a bare Mode S
  aircraft (ICAO `39FA0B`: no callsign, registration or enrichment).
- Spectrum limits: `GET /api/spectrum` serves `limits.bins.max` 2048, like the shipped config.
  `WAVEKIT_MOCK_SPECTRUM_BINS=<n>` (512–8192) raises the summary budget (`spectrumSummaryBins`), so
  Settings › FFT size offers 4096 and 8192 (`spectrumBins` in `buildMockServer()`).
- Retune latency: `WAVEKIT_MOCK_RETUNE_MS=<ms>` delays each `POST /api/tuner/:sourceId/frequency`
  before it takes effect and answers (`retuneMs`), to try dragging the spectrum past the capture
  as on a real receiver (about 300 ms to the first frame at the new centre, ROADMAP §8).
- Band navigation knobs, beside `retuneMs`; all off by default, so the mock behaves as without them:
  - `WAVEKIT_MOCK_FRAME_LAG_MS=<ms>` (`frameLagMs`): after a frequency write, frames keep the centre
    and epoch from before it for that long (frames in flight on a slow link).
  - `WAVEKIT_MOCK_CENTRE_ERROR_SHARE=<0–1>` (`centreErrorShare`): that share of the frames in the
    300 ms after a write carry the new centre over bins from the old one (rows drawn at the wrong
    frequency), keeping the frame's trust. A seeded generator picks them, so a run repeats.
  - `WAVEKIT_MOCK_SECOND_ACTOR=<everyMs>:<stepHz>` (`secondActor`): another client retunes the
    receiver every `everyMs` by `stepHz`, up and down in turn.
  - `WAVEKIT_MOCK_SCAN_HOPS=<hz>,<hz>,…@<dwellMs>` (`scanHops`): the scanner hops the receiver through
    those frequencies, one every `dwellMs`, as scanner writes.

  - `frameLog` (`buildMockServer()` and `setNavKnobs()` only): logs the frames around each write with
    `centreErrorShare` off too, the ground truth that no row was mislabelled. The scenarios turn it on.

  `setNavKnobs()` on the server from `buildMockServer()` changes any of them, `retuneMs` included,
  while it runs. While `centreErrorShare` or `frameLog` is on, the mock also logs every frame it sends in
  a write's 300 ms window and the first one after it; `takeNavFrames()` returns and clears that log (the
  ground truth for the trace's mislabelled metrics).

- Band navigation scenarios: `node scripts/ui-check.mjs --scenario=all --retune-ms=50,250,400` runs
  `drag-3-spans`, `drag-inside-zoomed`, `pinch`, `wheel-zoom`, `needle-drag-edge`,
  `external-retune-mid-drag`, `click-near-edge`, `step-across-edge` and `tuner-island-jump` on this
  mock. `retune-100`, named on its own (not in `all`), sets this browser's click-to-tune to move the
  centre and clicks the plot 100 times (`--retune-count=<n>`), each 50–500 kHz from the last on a seeded
  walk kept within 1 MHz of the start centre, waiting up to 3 s for each capture (`--scenario=<name>,…` picks some; `--frame-lag-ms=<ms>`, `--centre-error-share=<0–1>`,
  `--second-actor=<everyMs>:<stepHz>` and `--scan-hops=<hz>,<hz>,…@<dwellMs>` set the knobs above for
  the whole run). Each reloads the
  page on the default tuning, drives the plot with pointer events at 120 Hz, and records every
  animation frame with `window.__wavekit.navTrace` (dev builds only, `web/src/plot/nav-trace.ts`):
  the view, the live span, the tuned frequency, the pointer, the tuning writes sent, every draw the
  spectrum worker echoed since the previous frame (with the tuning trust of the newest frame meta then),
  the frame's `tuningTrust`, the gestures (pointer-up and key presses, at their events' time stamps) and the
  Plot's React commits. The report's `scenarios` section holds the
  metrics per scenario and latency: anchor drift, release delta, camera steps outside pointer
  motion, camera steps during a needle drag (`stillDragCameraStepPxMax`, where the view should stay
  put), discontinuities, tuning writes during a pan (`tuneCommandsDuringPan`, while the pointer is
  held) and on its release frame (`tuneCommandsAtRelease`: a retune on release lands here), retunes,
  Plot commits per 2 s of pan, the draw interval, retune-to-frame time and gesture-to-frame time
  (`gestureToFrameMsP50`/`P90`: from the pointer-up or key press that asked for a retune, queue time
  included, to the same draw; a retune sent while a press is held is a drag's and has none). A camera
  snap on a release frame counts in `stepOutsideMotionPxMax` and the discontinuities (past a 1:1 pan's
  last travel). `panTravelPx` is the camera's travel over one-pointer pans; `drag-3-spans` and
  `drag-inside-zoomed` fail (`panCheck`, with its arithmetic) when it falls more than 10 % plus the
  3 px dead zone per stroke short of what the pointer asked. Each result also gives the input events
  sent and their achieved rate inside paced bursts (`inputRateHz`; a loaded host sends far fewer than
  120/s), the host's load averages at its start and end, and the page's own writes (`pageWrites`).
  `drawIntervalMsP95` is the draw cadence over every echo (several in one page frame included): the
  mock's frame rate dominates it, so it says little about navigation. With
  `--centre-error-share` the trace is also given the mock's frame log: `mislabelledFrames` (sent with
  the new centre over the old bins), `mislabelledDraws` and `mislabelledDrawShare` (draws at the new
  centre before any truthful frame there; a lower bound), and tune-to-frame runs to the first truthful
  frame's draw, so the knob reads as worse, never better. The frame log is on for every mock run (knob
  or not), so `mislabelledDraws` is 0, not null, without the knob; `wrongRows{Commanded,Relay,Unverified,UnknownTrust}`
  split it by the trust the page held at each draw, and `newCentreDraws…` split the draws at a retuned
  centre in the second after it (measurable on a real core, which has no frame log). Discontinuities count every camera jump,
  intended ones included: in `step-across-edge` and `tuner-island-jump` the key step or tuner jump that
  moves the view counts, as does the edge follow in `needle-drag-edge`. `truncated` says the trace hit
  the recorder's frame cap (about 2.5 min at 120 Hz) and lost its last frames. `--out=<dir>` (outside the repository) keeps each
  raw trace as JSON. On a loaded host `--gpu=on` keeps the page's frame rate usable; a frame that
  stalls for seconds shows in the trace's `t` and skews the timings.
- Target mode, for the session that owns a core (`WAVEKIT_UI_CHECK_LIVE=1`):
  `node scripts/ui-check.mjs --scenario=<name>,… --target=<core URL>` runs the same scenarios on the dev
  server proxying to that core (legacy access only: pairing would be a write) and prints its plan on
  stderr first. It sets no knob (a knob flag is refused) and keeps no frame log; the harness itself sends
  only GETs (the tuning it starts on), so every reset is the tuner island typing the start tuning back
  (after a recentre 1.5 capture widths away when the centre lies inside the capture) and every retune a
  gesture, the page's writes counted per scenario. `external-retune-mid-drag` needs the harness's own
  write and is skipped ("unsupported in target mode"); `click-near-edge` keeps the core's passband. The
  run ends by typing the start tuning back (`restore` in the report) and compares the live-audio settings
  with the start's (`liveAudioMismatch`) and the tuner's sample rate, gain and gain mode, read by GET alone
  (`receiverMismatch`, both values; a difference fails the restore and is never written back). Its guards: the core must be on this machine's loopback
  (`localhost`, `127.0.0.1`, `[::1]`); it does not start while a non-passive scanner job is live
  (`GET /api/scanner/jobs`: a sweep, listen-scan or identify hunt, paused included) and stops if one
  starts; the tuner it starts on is pinned; the page's writes pass only as
  `POST /api/tuner/<that tuner>/frequency {hz}` and `PATCH /api/live-audio/config {offsetHz}` (anything
  else is aborted, listed in `blockedWrites` and fails its scenario; `pageWrites` is keyed by classifyWrite's
  label), and the dev server holds the same rule ahead of its `/api` proxy for anything that reaches it
  (any other write is answered 403 and listed with a `dev server:` reason); the page's `/ws` sockets (its workers' included) are relayed to the core by the run itself, the
  core's messages untouched and the page's passed only as its subscriptions (`subscribe`, `unsubscribe`,
  `activity:subscribe`, `activity:unsubscribe`; anything else is dropped and listed in `blockedWrites` as
  `WS …`, `target.routedSockets` counts the sockets); `--retune-count` is capped at 200 and the deadline is
  worked out from the scenarios (the plan prints the sum); on SIGINT, SIGTERM, SIGHUP or the deadline it
  stops the gestures and types the start tuning back (up to 30 s) before it exits 2 (`restoreOnAbort` in
  the report; `via` is `end+abort` when the signal came during the end's own restore), and prints the
  start tuning line for a hand restore. No library handler ends the run first: Playwright's are off, the
  dev server's SIGTERM and stdin-end exits are removed, and the run refuses to start if any other appears.
  An uncaught exception or unhandled rejection ends the run through the same restore (exit 2, `cannotRun`
  starting "Crashed"). `scripts/ui-check.mjs` runs the run in its own process group (its pid on stderr), so a
  terminal Ctrl-C reaches only the wrapper, which forwards SIGINT, SIGTERM and SIGHUP; if the wrapper dies
  anyway, the run sees its IPC channel close and ends through the same restore ("The scripts/ui-check.mjs
  wrapper went away"). `tests/live-core/nav-target-browser.test.ts` runs it, an abort included, against this
  mock on an ephemeral port; `tests/live-core/nav-target-signal-browser.test.ts` ends the command mid-run
  with a SIGINT to its process group, a SIGTERM, an injected crash (`crash-preload.mjs`) and a SIGKILL of
  the wrapper.
- Link advisories (`link-advisories.ts`): `GET /api/resources` and a `resources:snapshot` every 2 s
  (`WAVEKIT_MOCK_RESOURCES_MS`, `resourcesIntervalMs`) carry `linkAdvisories` for `rtl-0`, kept by the
  core's episode rule (`episodeSince` from the first `dropping` until 60 s without one). It starts with no
  entry. `POST /__mock/link-advisory` drives it: `{ "level": "dropping", "lossReason": "core-busy" }`
  (`lossReason` defaults to `source` on `dropping`), `{ "level": "none" }`, `{ "level": "absent" }` (no
  entry), `{ "endEpisode": true }` (as if 60 s had passed without dropping; 409 while dropping). Each
  change is broadcast at once. `node scripts/ui-check.mjs --flow=notices` uses it.
- Retune sweep: `WAVEKIT_MOCK_RETUNE_SWEEP=1` (`retuneSweep` in `buildMockServer()`, `retune-sweep.ts`)
  retunes, from the first spectrum subscription, through 1090, 131, 136, 119.7, 144.6, 98, 438.9,
  446.1, 431.1, 868.9, 162 and 155 MHz every 1.5 s, then parks at 431.0125 MHz at 1.024 MS/s. Each window
  has its own steady signals and discoveries, a saved frequency sits at 399.502 MHz, and frames follow
  the tuner's sample rate. Parked, only four signals may be labelled in the plot.
- Activity store lifecycle: `GET /api/activity/status` reports `stats.lifecycle`. With
  `WAVEKIT_MOCK_ACTIVITY_STORE=opening` (or `retrying`, next attempt every 5 s; `activityStore` in
  `buildMockServer()`) Activity reads answer the core's 503 `ACTIVITY_UNAVAILABLE` until
  `WAVEKIT_MOCK_ACTIVITY_OPEN_MS` after start (never without it), so the drawer shows
  `Activity is starting…` or `Activity store unavailable, retrying`.
- Receiver feed (`source-feed.ts`): `POST /api/sources/rtl-0/pause` and `/resume` as the core
  answers them (`{ id, feed, changed }`, idempotent `changed: false`, 404 `SOURCE_NOT_FOUND`).
  `GET /api/sources` and `source:status` carry `feed`; while paused the source reads not connected,
  no spectrum frames or decoder messages are sent (the waterfall freezes) and every wanted decoder
  on it is suspended with reason `source-paused`, which `GET /api/decoders/summary` (`decoder-summary.ts`)
  reports as the `source-paused` verdict with a `resume-source` action. A resume reads `resuming` for `resumeMs`
  (default 400 ms). The held feed carries the tuning at pause time as `restoreTuning`; a plain resume
  changes no tuning (centre, rate, gain mode and gain then read unverified in `unknownFields` until set;
  `WAVEKIT_MOCK_MEASURED_RATE=<hz>` (`measuredRateHz`) adopts that measured rate with
  `measuredFields: ["sampleRate"]`), `{ "restoreTuning": true }` writes it back to the mock tuner, and any other body
  answers 400 `INVALID_RESUME_REQUEST`. `WAVEKIT_MOCK_RESUME_FAILURES=<n>` (`resumeFailures`) makes the next `n`
  resumes answer the core's 503 `SOURCE_RESUME_FAILED` with the feed in `error`, to try Retry.
  `WAVEKIT_MOCK_PERSIST_FAILURES=<n>` (`persistFailures`) makes the next `n` pauses or resumes
  answer 200 with `persisted: false` (the change holds but was not saved), to try the unsaved
  warning's Retry.
  After a plain resume `GET /api/sources` carries `tuningUnproven` (cause `plain-resume`) and the
  tuner state `resumeOutcome` (`another-client`) until a restore resume or
  `POST /api/tuner/:sourceId/take-back`, which takes the tuning back (`resumeOutcome` `operator`).
  `WAVEKIT_MOCK_TAKE_BACK=blocked` or `=nothing-held` (`takeBackRefusal`) makes take-back answer
  the core's 409 `TUNER_TAKE_BACK_BLOCKED` or `TUNER_NOTHING_HELD` instead.
  `WAVEKIT_MOCK_SOCKET_OMITS_FEED=1` (`socketOmitsFeed`) leaves `feed` out of `source:status`, as
  an older core's socket did, while `GET /api/sources` keeps it.
  `WAVEKIT_MOCK_SECOND_SOURCE=1` (`secondSource`) lists a second receiver, `rtl-1`, after `rtl-0`:
  its source row, tuner state and its own pause / resume only (no decoders, spectrum or tuner writes),
  to try which receiver the plot, the Receiver island, the palette and `P` act on.
- Legacy core: `GET /api/access/bootstrap` is not mounted (404).
- Exception: operator data (`operator-data.ts`) is served as a protected core serves it, so the
  saved frequencies show: `GET /api/operator-data`, saved-frequency create / replace / delete with
  the revision token and core's error bodies (a 400 or 428 names the failing field in `fields`; the
  mock's `expected` text for a schema failure points at the API docs instead of core's per-field text), preference patches, `operator-data:snapshot` on subscribe and
  `operator-data:updated` after each change. Seeds are `MOCK_SAVED_FREQUENCIES` in `data.ts`.
  A real legacy core answers 404 there; the web app then says saved frequencies are unavailable.
- Exception: the Settings routes (`settings.ts`, registered from one marked block in `server.ts`)
  are mounted as a protected core mounts them, so the Settings drawer can be exercised. A real
  legacy core serves `GET /api/station` only (no PATCH, `writable` absent or false), answers
  `GET /api/decoders/:id/settings` with the route 404 (`NOT_FOUND`) and `PATCH /api/decoders/:id`
  with 501 `DECODER_CONFIG_UPDATE_UNSUPPORTED`, and does not mount `GET /api/config/export`.
  Mocked: `GET` / `PATCH /api/station` (`writable: true`, revision as If-Match, country pinned
  by YAML, core's validation order and bodies, `changed`, `appliesOnRestart: ["readsb"]` on a
  move, `coverageCleared` beyond 1 km); `GET /api/decoders/types` with the core's option
  descriptors and patch allowlist (`decoder-options.ts`, a snapshot of `src/decoders/options`);
  `GET /api/decoders/:id/settings` and the WG8 merge patch `PATCH /api/decoders/:id` (If-Match,
  `DECODER_OPTIONS_INVALID` issues with core's rule text, `DECODER_OPTION_NOT_PATCHABLE`,
  `pendingRestart` until a start or restart; `mode` auto / always / off applied at once, with
  `DecoderInfo.mode` / `modeSource` on every status); `POST /api/decoders/:id/{start,stop,restart}` with
  `DECODER_ALREADY_RUNNING` / `DECODER_NOT_RUNNING`; `GET /api/decoders/:id/log?lines=` (synthetic
  lines); `GET /api/storage` (every area, the scanner storage `parts`, activity retention, filesystem, the sizes' `count` state); `GET /api/config/export`
  (redacted YAML); `GET /api/status` (`version`, `uptime`). Preferences:
  `PATCH /api/operator-data/preferences` (`patch-preferences` `set` / `reset`) in
  `operator-data.ts`.
- `/stream` sends the core's `X-Audio-Format` / `X-Sample-Rate` / `X-Channels` headers and, like a
  legacy core since WG7, `Access-Control-Allow-Origin: *` on every answer and a 204 preflight on the
  stream paths: the page fetches it cross-origin directly. While live audio is stopped the connection
  is dropped, as the core's audio server is then not listening.
- Listen squelch and Source as the core's Listen contract: `squelchMode` `auto | manual | open`
  (`noise` stored as Auto without the voice check, manual at 0 as `open` unless a tone squelch is set),
  `voiceOnly` and `listenMode`. The voice check (`autoSquelch`) opens on speech only: a `voice` signal
  after 1 s, or its CTCSS tone after 750 ms; a bare carrier (the steady signal at 162.400 MHz),
  data and pagers keep `waiting`. `autoRoute` reports the mode in force (`analog` while Open) and the
  reason (`squelch-open`, `no-decoder` when Digital has no voice decoder covering the channel, even
  while the voice service is stopped). The DMR call at 161.150 MHz plays as `digital` once
  `POST /api/digital-voice/start` runs the voice service. With `WAVEKIT_MOCK_VOICE_ENCRYPTION_UNKNOWN=1`
  (`voiceEncryptionUnknown`) the call says `encryptionKnown: false` and, as on the core, is never
  routed: `autoRoute.active` stays off `digital` and Listen reads `DMR voice · checking…`.
  `node scripts/ui-check.mjs --flow=listen` drives the Listen flow against this mock.
- Matched against a real core (lot C7): frames cover only the usable 80 % of the capture (`binCount`
  below the bins asked for, track edges on the summary bin grid), error bodies are the core's
  (`{ error, code, message, correlationId }`, `VALIDATION_ERROR` with `details`, route 404
  `NOT_FOUND`), identify answers `starting` and sends `waiting-for-signal` before the job turns
  `running`, and `dataRate` is KiB/s.
- Spectrum subscriptions honour `backfillMs` like the core (WG1): up to 64 recent frames of the
  current epoch, oldest first, `backfill: true`, counted in the ack's `backfillFrames`.
- Recordings (`recordings.ts`): `GET /api/recordings` with the core's query parameters (`limit`,
  `cursor`, `kind`, `decoderId`, `kept`, `discoveryId`, `talkgroup`, `source`, `minHz`, `maxHz`,
  `since`, `until`, `q`, `copies`) and page fields (`revision`, `indexing`, `matched`, `counts`
  with `copiesTotal`, `truncatedBefore`), the file download, Keep and delete. Scanner analog items
  carry `copyOf`; one seeded ghost pair (made-up frequencies) has a copy of a voice heard again off
  the raster, which `copies=false` leaves out of the listing and `matched` (a Kept copy never). The seeded scanner recordings cover the
  naming cases: a three-part transmission split by roll-overs (`Part 1 of 3 · continues`), a lone
  rolled-over file whose chain is not known yet and whose carrier sits 0.3 kHz off the raster on
  an unsaved channel (`FM voice`, `Continues…`), and files on a saved frequency (its saved name). Three
  more hold no speech, on made-up channels: a pager burst and a data burst (`Digital signal`) and one nothing was
  recognised in (`FM transmission`). The two `Digital signal` rows use the `other` category and stay out of Voice.
  `node scripts/ui-check.mjs --flow=naming` reads them. `recordings:changed` is sent on the `recordings`
  channel when the catalogue changes, with its `revision`. `sort`, `groupBy=frequency` and `groupHz` answer as
  the core: one group per channel (here the nearest 6.25 kHz) with its name, counts and latest recording, the
  recordings without a frequency under `null` (`groupHz=unknown`), and the same refusals.
- Many recordings: `WAVEKIT_MOCK_MANY_RECORDINGS=1` (`manyRecordings` in `buildMockServer()`,
  `recordings-many.ts`) serves 4,000 seeded recordings on 500 channels with invented names (two of them very
  long, some channels without one), 180 of them without a frequency, and adds a call every 15 s.
- Recordings without a clear voice: `WAVEKIT_MOCK_NO_CLEAR_VOICE=1` (`noClearVoice` in
  `buildMockServer()`) adds runs of short scanner recordings whose facts say `noClearVoice`, to see them
  fold in Activity and Recordings. With many recordings, about four in ten say it.
- Recording links, as the core: every dsd-fme call recording has its `call_end` Activity row and
  every scanner analog recording a `recording-change` row (seeded ones within the 45 min history,
  each new call as it lands), linked by the summary's `recording: { id, durationMs }` (the item's
  `key`) and the item's `activityEventId`. As the core's catalogue, a new call is linked at once but
  listed and served (its file route 404 until then) only `RECORDINGS_IN_PROGRESS_MS` (10 s) later,
  so the Activity row's **Saving** disc turns into Play. `GET /api/activity` takes `hasRecording` and
  `refs=recordingId:<key>` (other ref types match nothing: mock rows carry no refs), and the file
  route plays a `dsd~<name>` key. Scanner DV files have no row, as on the core. The seeded
  dsd-fme call files are YSF (a core lists and plays no dsd-fme P25, NXDN, dPMR, ProVoice or M17
  call file; `tests/mock/recordings.test.ts` checks every seed against the core's gate), and the
  call recorder's are P25 and D-STAR (the mock keeps them for the UI path; a core serves no call
  recorder file while `DV_CALL_RECORDINGS_SERVED` is off): a core lists and links no DMR call recording while DMR
  recordings are off, so the mock seeds none. As the core (rule six), a call file (`dsd-fme-call`,
  `dv-call`) is listed, counted and served only while its call row links it (`activityEventId`):
  seeded calls older than the 45 min history have no row, so they are absent and their file
  route answers 404 by id and by key (`tests/mock/recordings-call-link-gate.test.ts`). A Kept
  call file (the seeded kept ones, or one kept through the mock) records its Keep's clear verdict
  and stays without its row until it is unkept. Scanner DV files keep the scanner's own rules and
  stay listed.
- Channels (`activity-channel.ts`), as the core: each scanner analog recording row carries
  `channel: { discoveryId, frequencyHz }` and is titled by its `content` (`FM voice`, `Digital signal`,
  `FM transmission`), with the signal's own start (`producedAt`) and length (`signalDurationMs`); `GET /api/activity` and
  `POST /api/activity/facets` take `channelHz` or `nearHz` with `toleranceHz` (a row without
  `channel` matches by its own frequency within ±6,250 Hz, and the answer says `channelMatch`),
  and facets count the `channel` dimension. Scanner analog catalogue items carry `speech` and
  `keptBy` (`unchecked` and null on other kinds), and `GET /api/recordings` takes the same channel
  parameters. Linked scanner analog items also carry the Activity record's `content` and `signal`.
  Scanner analog items also carry the kept file's `facts` sidecar (finish codes, admission numbers, the
  tone), seeded to cover every tone state the Transmission view words: a CTCSS tone, a DCS code,
  `tone: null` (measured, none heard), no `tone` member (not measured), and `facts: null` (an older
  file).
- Scanner (`scanner.ts`, registered from `server.ts`): the core's `/api/scanner` routes with their
  schemas and error codes: status, settings (GET / PATCH with provenance and bounds), the EU
  bandplans (plus a `pager-431` plan), plan previews from a port of the core's planner (hops,
  sweep period, poi, estimates, impact naming the running mock decoders, lockouts, issues), jobs
  (create with takeover consent, pause / resume / cancel / delete, live PATCH with `range-locked`,
  hits) and discoveries (seeded from `DISCOVERY_SEEDS`, the core's filters, sort, cursor, operator
  PATCH, delete, observations, listen). A passive in-window job is always present; a sweep steps the
  mock tuner hop by hop (origin `scanner`), holds on active mock signals (`holdingOn` is a track id, as in the core; a PATCH whose exclusions
  cover the held frequency ends the hold) and emits `scanner:job`,
  `scanner:progress` (2 Hz), `scanner:discovery`, `scanner:activity` and `scanner:status` through a
  per-key limiter like the core's. Operator tuner writes pause it `preempted-operator` until
  `resumeAt` (60 s after the last write by default); identify results update their discovery.
  Not mocked: decoded-elsewhere and band-plan skip layers, probes, recordings, evidence, captures
  (an empty list), monitor jobs.
- Spectrum tag cases (synthesised, in the default window): at 161.3125 MHz a DMR control channel
  keyed 0.6 s every 14 s, decoded with colour code 7 and no talkgroup or source (a proven tag that
  stays lit between bursts, "No calls heard yet — control channel only", no Activity rows); at
  161.7375 MHz a continuous weak 4FSK carrier, 9 kHz wide, never identified (the quiet
  `Unidentified · 4FSK ~9 kHz` tag).
- `data.ts` holds the canvas data (signals, band plan, decoders, messages, identify plans),
  `spectrum.ts` the frame synthesis, `audio.ts` the audio server, `server.ts` the routes and
  `buildMockServer()` (used by `web/tests/mock`).
- Receiver controls live in `receiver.ts` (registered from one marked block in `server.ts`): the tuner
  setting routes and `PATCH /api/tuner/:id/config` with the core's validation codes and messages,
  `GET /api/receiver-capabilities[/:id]` for an RTL-SDR with an R820T (29-step gain table, rate
  presets, 15 controls) and `GET /api/tuner-relay` (port 1234, exclusive). Writes emit
  `tuner:command-sent` then `tuner:state-changed`; a new sample rate bumps the spectrum epoch (the
  synthetic frames keep their 2.4 MS/s span). `WAVEKIT_MOCK_RELAY_CLIENT=1` starts with an SDR++
  client holding the tuner (`TUNER_CONTROL_EXTERNAL` until the panel takes control back).
  `POST /api/tuner/:id/gain` takes `{ "gain" }` (tenths of a dB) or the deprecated `{ "tenthsDb" }`,
  and two different values answer 400 as on the core. `GET`/`PUT /api/tuner-band-gain` serve the
  core's default per-band gain table in memory with its PUT rules and 400 body (`BAND_GAIN_INVALID`).
- Overload hint: `WAVEKIT_MOCK_OVERLOAD_HINT=1` (`overloadHint` in `buildMockServer()`, or
  `server.scanner.overloadHint(percent | null)`) adds the scanner engine's `overloadHint` at the
  tuner's manual gain (absent in AGC, as on the core).
- Gain advice: `WAVEKIT_MOCK_GAIN_ADVICE=1` (`gainAdvice` in `buildMockServer()`) starts the tuner with a
  `too-high` `gainAdvice`; `POST /__mock/gain-advice` (`{ "state": "too-high" | "none" }`, or
  `server.receiver.gainAdvice(state)`) raises or ends it. Any tuning write resets it to `none`. Without
  either, the tuner state has no `gainAdvice`, as an older core's.
- Missing scanner history: `WAVEKIT_MOCK_HISTORY_RECOVERY=1` (`historyRecovery` in `buildMockServer()`)
  starts with a `historyRecovery` id in the scanner status, until `PATCH /api/scanner/settings` accepts that
  id (`{ "acceptRecoveredHistory" }`, 409 for another).
- Activity records: `GET /api/activity/:eventId` returns the message's full decoded JSON as
  `decodedData` (`MockMessage.data`), so the message card can humanise what the core's fields leave
  out (rtl_433 extras, APRS weather, an unknown `Generic-Remote` model). Entity keys follow the
  core's formats (`talkgroup:`, `capcode:`, `callsign:`, `sensor:<model>-<id>`, `reg:`, `node:`,
  `icao:`, `mmsi:`), and AFR1234 and F4ABC-9 sit where the Map's fleets put them.
- Stored trails: `GET /api/activity/trails` keeps `categories` (comma-separated) like the core.
  Besides the fleets' tracks, the first aircraft reports a position over VDL2 every 10 minutes of
  its lap, rounded to 0.1° (`aviation-data`), for the Map's ACARS layer.
- Activity floods (`activity-floods.ts`, `activityFloods` in `buildMockServer()`, on for `pnpm mock`,
  off with `WAVEKIT_MOCK_ACTIVITY_FLOODS=0`, off by default in tests): the repeats a live receiver
  makes, so Activity's folding can be seen. A synthetic aircraft (ICAO `ABC123`, callsign `WKT101`
  every 10th decode, carrying `coalesced` for 10 receptions as the core's merged entity rows do:
  its own and 9 heard 40 ms apart since the previous row, so no reception counts twice; every row
  lists its altitude and carries the stored identity `aircraft: { callsign: "WKT101" }`, and the
  fixed aircraft messages carry theirs too) at 2.5 decodes/s, a POCSAG tone-only beacon
  (capcode `0042001`, `Message type: unknown`) every 45 s ± 3 s, and a DMR call on TG 99 every
  3 min: 12 overs from radio 4242, each a `call_start` (no duration; the first with no radio yet)
  and a `call_end` 2.4 s later carrying the duration, as dsd-fme sends them. The history holds
  30 min of beacons and calls and the last 3 min of aircraft; live, they follow the same schedule of absolute time while a WebSocket
  client is connected. The mock keeps its newest 2 000 Activity rows (about 13 min of floods).

The settings mock also serves `GET`/`PUT /api/decoders/efficiency/budget`: Auto resolves to
4 cores from 8 CPUs, and numeric budgets accept values greater than 0 and up to 64.
Its `source` starts as `default` and becomes `saved` after a successful `PUT`, so the Settings
row shows its saved-override note.
`GET /api/decoders/efficiency` includes the resolved `budget` and illustrative per-source
core usage (0.25 cores per running, unpaused decoder).

`GET /api/decoders/summary` gives each decoder the core's verdict (`decoder-summary.ts`, the same
codes, wording and actions as the core). Tuned within 200 kHz of 1090 MHz while the budget is
still the default Auto, ADS-B pauses as `efficiency-budget` ("ADS-B paused: CPU budget full",
first action `raise-budget`); saving any budget, or starting ADS-B yourself, lets it run again.
Each item carries the core's `name`; `?hz=<Hz>` adds `coversHz` (whether the decoder's band holds
that frequency, the core's 200 kHz rule; a decoder with no known band covers it where a built-in
EU band plan range lists one of its protocols, as the core does) and a bad `hz` answers the core's 400. A failed decoder
with a restart pending reads "failed: restarting on its own" without the `restart` action.
The mock mirrors the core's host-busy wording (a status with `hostBusy` reads "decoding: host busy: samples were dropped
on several streams") and the "; retrying in <n> s" suffix of a loss stop with a future `efficiency.retryAt`.
The LoRa and ISM decoders carry synthetic `counters` (`MOCK_COUNTERS`); while listening, both read
`reception: "heard-undecoded"` with the core's "listening: heard signals but decoded none" sentence (the host-busy
sentence wins while the host is busy; `reception` stays).
`tuned-cases.ts` holds the tuned card's cases for tests (1090 MHz ADS-B paused, decoding, decoding while the host is busy,
shed for its own loss with a retry, and waiting at a paused receiver, with
the pager's VFO channel there, ADS-B decoding with a stray pager decode stored at 1090.062 MHz in the channel's
`activity` (`expect.latest`: an ADS-B decode, never the page), a synthetic 466 MHz pager and DMR, a pager restarting on its own,
an unknown frequency, a proven discovery), each built through the same summary.

- Transmissions (`transmissions.ts`): `GET /api/transmissions/:ref` answers `rec:` and `evt:` refs from the
  mock's recordings and Activity rows with `id` null (the mock mints no transmission ids); a `tx_` or `obs:`
  ref is 404, a malformed one 400. A digital call lists its file only when its row links it; an unlinked
  call file's `rec:` ref is 404 like an unknown one, and an unproven or encrypted call's `raw` block and
  `GET /api/activity/:eventId` row name no file, key or recording link (as the core). An analog
  recording's `copy` names the original its `copyOf` names and the copies naming it, from the catalogue items.
