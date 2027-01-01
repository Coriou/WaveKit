# Web dashboard — design log

Living record of the web dashboard design phase. The design itself lives on the
canvas; this file holds the why, the open questions and the core gaps, so every
session and every machine can pick the work up.

- **Canvas:** the design canvases are in [`canvas/`](canvas/README.md).
- **Status:** implemented in [`web/`](../../web/); the user guide is [Using the web app](../WEB-APP.md). Entries below are dated decisions and may describe earlier states.
- **Started:** 2026-10-10

## How we work

- **The canvas stays the design source, also after the web app build starts** (owner,
  2026-10-12). New designs and edits are iterated on the canvas first, then carried into code;
  never designed directly in code. So the canvas must keep matching the app: the design-system
  pass gives every canvas component a named counterpart in the app (inventory board), and a
  change that lands in code without the canvas is a drift to fix.
- **Explore, then promote** (design system v1, 2026-10-16). The tokens and component recipes have
  one source, `packages/brand/tokens/ui.css`; the canvas Kit board mirrors it and every board
  imports Kit. A new look starts on the canvas: a board tries it in a local `<style>` marked
  `/* wk-explore: <what> */` (or inline). Once the owner approves it, the rule moves into
  `ui.css` (`python3 -I packages/brand/source/build_ui.py`), Kit is re-synced
  (`node scripts/web-canvas-kit.mjs docs/web/canvas/Kit.dc.html`) and republished, and the board
  drops its local copy. `grep -l "wk-explore" docs/web/canvas` lists the open explorations; the
  drift test (`tests/unit/repo/web-canvas-kit.test.ts`) fails when `ui.css` and Kit disagree.
  New colours still need the owner's approval (the validator pins the token block by hash). The
  web app (C) and the Pi pages (B) load the same file. Reference:
  [`packages/brand/docs/ui-kit.md`](../../packages/brand/docs/ui-kit.md).
- **Performance is a first-class requirement at every stage** (owner, 2026-10-12): the UI must be
  super responsive, fast and cheap to run. Design decisions count too: weigh the cost of what we
  draw (e.g. `backdrop-filter` glass over a 60 fps waterfall, large blurred surfaces, many live
  DOM nodes in lists, animated meters) and prefer designs that stay cheap at full frame rate.
  Every spec and plan states its performance budget and how it is measured.
- All design work lives on the **`design/web-dashboard`** branch, pushed to GitHub.
  Merge `origin/main` in at the start of each session (and whenever core lands
  something relevant) so the design tracks the real core:
  `git fetch origin && git merge origin/main`.
- The core team reads [CORE-GAPS.md](CORE-GAPS.md) on this branch and picks items
  into `docs/ROADMAP.md`.
- One topic per design session. Start with "continue the web design: <topic>";
  the agent reads this file and the relevant canvas boards first.
- Feedback between sessions goes in canvas comments; the next session reads them.
- At the end of a session, update the decision log, open questions and core gaps here.
- A board is **frozen** only when the owner says so; frozen boards are not redesigned
  without an explicit ask.
- The canvas boards (`*.dc.html`) are interactive references, not production code.
- After every canvas update, the boards are copied to [canvas/](canvas/) and committed
  with the docs, so the design has history and a backup. The canvas stays the source of
  truth; the copies are read-only snapshots.

## Goal

An SDR++-class receiver in the browser (and later a mobile app) with a far more
refined UI, plus everything WaveKit decodes: listen to the air, see emissions,
and read what was decoded. Full screen on desktop, clutter free, inspired by the
Pi image UI, using the brand in `packages/brand` (ink/phosphor palette, D-DIN
Condensed + Noto Sans, Tabler-based icons).

## Canvas map

| Board | What it is | State |
| --- | --- | --- |
| C · Immersive | **Chosen shell.** Full-bleed spectrum, floating glass islands. Tweaks `openDrawer`, `loading` (the drawer and pane skeleton, brief / hold) and `pairing` (the Pair this browser chip: whole in the Tuner–Receiver gap, title only when tight, under the top row beside a full-height drawer, above the bottom row when narrow; `sheet` / `sheet error` open the pairing sheet: code, optional name, Pair, a used-code error; the app itself asks for the code on a page of its own, `connection/PairPage.tsx`), `updateToast` ("WaveKit was updated · Reload", kept until used). The tuned card is 340 px, as wide as Listen; a recording Listen saves toasts its file name | Active |
| Spectrum + waterfall | Live mock with every decoded signal type at a realistic frequency: zoom, pan, retune past the capture edge, drag VFO / band edges, saved-frequency tags, squelch line. A click tunes where it lands at the zoom's precision (a signal within 4 px wins). Band ruler under the lanes (8 captures up to the whole tuner range: band plan, heard density, saved dots, the view window, the tuned tick; press or drag goes there) ending with the one zoom (− Fit +; past Fit, − widens the ruler). Dragging past the capture slides the view at once and the receiver follows one retune at a time (`retuneMs`); what no frame covers yet is hatched (`dragDemo`). Follows the ground; Match-accent waterfall plus Amber / Mono / Classic; `paperRamp` tweak to pick the Paper ramp | Active |
| Tuned-signal card | What is on the tuned frequency: one anatomy for every signal type | Active, reworked |
| Tuned card, every signal type | Gallery of the card for all 18 mocked signals (voice, fleets, messages, sensors, audio only, unknown) | Active |
| Tuner island | Digit tuning, typed entry with suggestions, mode, bandwidth, step, saved frequencies | Active |
| Receiver island | Sample rate, gain table, AGC, bias-T, PPM, advanced (direct sampling, DC removal, IQ correction) | Active |
| Listen island | Listen, squelch meter with auto/off, tone squelch ("Waiting for 88.5 Hz" in the header while the gate holds, tweak `toneDemo`), volume, analog vs decoded voice, AGC, filters, Record audio (a WAV saved in the browser's downloads, its file name said after); breaking up (`Breaking up · 71% heard` beside Listening while over 10% of the last 10 s of expected audio did not play, the figure and total missing in Audio options) | Active |
| Decoded messages + Decode card | One card anatomy for every decoder; JSON fallback for unknown rtl_433 models | Active |
| JSON viewer | Syntax colours, wrap, copy pretty / one line | Active |
| Activity | The drawer (search with typed chips, one list, detail pushed in with Back, audio replay, transcripts, live feed) plus its columns pane: pinned searches side by side, attached to the drawer's left; a switcher row when there is no room. `mode` tweak: wide / drawer / narrow | Active, wide mode reworked |
| Map | Everything with a position around the station on a real Brittany coastline: layer rail, overlays and legend, collision-free labels, cluster chooser, location setup, last-hour replay chip, tile source. Wired into C (Map in the dock) | Active, second pass |
| Recordings | What you kept: day-grouped list, rows that open in place with waveform + trim (or an IQ thumbnail), name and note, transcript, download / copy link; shared player; IQ "play as source"; storage line; live manual recording. Wired into C (Recordings in the dock); Keep (S) added to Activity | Active, first pass |
| Command palette (⌘K) | Tune, change any setting (colour scopes with live preview; every Settings row reachable), act on Activity; nested scopes, live preview, frecency, undo; Install WaveKit (the browser's prompt, else how to install; tweak `install`). Wired into C (⌘K in the dock) | Active, first pass |
| Settings | One registry of settings shown three ways: a wide right drawer (search, eight groups with a scroll-spy rail, decoder pages), the islands' "All … settings" links, ⌘K. Changed marks and reset, locked values, an Apply bar for changes that restart something or touch the hardware. Station › Country and the Band plans page (plan stack, import, band list, band editor). Station › Location: lat, lon field with Use my location (staged for Apply, errors outside HTTPS; tweak `geo`). System › Signed-in devices page on a protected core (this browser, rename, Sign out with confirm or Undo, Sign out everywhere, the receiver command; tweaks `openAt` devices…, `access`). Wired into C (gear in the dock) | Active, devices added |
| Settings on a phone | The same Settings, full screen: groups push in as their own screens | Active, first pass |
| Scanner | Discoveries drawer, one-row Watch here and the live hit log; "Scan a band" in the header opens the plan pane beside it. Wired into C | Active, fourth pass |
| Scan planner | "Scan a band" as a pane attached to the Scanner drawer (pushed in as a screen on narrow windows): presets and lanes from the active band plan, one-lane ruler, range table with channel spacing; running mode (capture window, pass fill, ticks, mid-run edits behind Apply). Wired into C | Active, second pass |
| Identify | Every identify state of the tuned card, with Wait until a transmission (one wait counted up across jobs) and Nothing heard | Active, first pass |
| Orange "CORE GAPS" sticky | Visual copy of CORE-GAPS.md | Mirror |
| Kit | Styles only: `packages/brand/tokens/ui.css` verbatim plus the canvas fonts; every board imports it first | Mirror of `ui.css` |
| Components | Design system v1: foundations and every recipe in three scopes (True black + Mono, Ink + phosphor, Paper + Mono), what each replaced, the recipe inventory; the loading skeleton as a `wk-explore` recipe | Active |

## Decision log

- **Shell: direction C (Immersive).** The spectrum is the app; chrome floats over it
  as "liquid glass" islands (translucent, heavy blur + saturation, light top edge).
  Tuner top-left, Receiver top-right, Listen bottom-left, nav dock bottom-centre,
  tuned card or Activity on the right. Only one island panel open at a time.
  *Why:* closest to "SDR++ but beautiful"; keeps the signal visible at all times.
- **Audio follows tuning, like SDR++.** No pinned second channel. *Why:* one tuner,
  and it matches operator expectations.
- **Spectrum interaction.** Click tunes and snaps to the nearest signal; plain scroll
  steps; ⌘/pinch zooms around the cursor; drag pans and retunes the hardware at the
  capture edge; tuning outside the capture recentres. Band edges are draggable once
  zoomed in. *Why:* the band was too thin to grab at full span, and the operator must
  be able to move anywhere without leaving the spectrum.
- **Frequency entry.** Digits step by place value (click top/bottom half, scroll,
  arrows); typing opens assisted entry that accepts MHz, kHz, GHz, relative steps
  (`+25k`), channels (`ch 16`, `pmr 3`, `ais`) and saved names, with band and mode hints.
- **Saved frequencies are first-class** and stored in core, shared by every client.
- **All operator settings live in core** and sync across clients, including the
  planned mobile app: Activity columns, pinned searches, recording preferences, saved
  frequencies.
- **Squelch UX.** One row, `Auto | Manual | Open`, the same words in Listen, Settings
  and ⌘K; Voice only is a switch under Auto (NFM). Signal level and threshold on one
  bar; dragging the line selects Manual at once; the spectrum's dashed line shows in
  Manual only. `Q` opens and goes back. A core setting, shared by every client.
- **One line says what you hear.** The Listen title is one state (`Quiet`, `Waiting
  for voice`, `Listening`, `Open`), and a state that holds audio back carries its one
  way out beside it (`Play anyway`, with Undo in the toast). *Why:* a carrier waiting
  for voice used to look like a broken receiver, with no exit but jargon.
- **Analog and digital audio.** Source `Auto | Analog | Digital`, a core setting,
  always played from the core's `/auto`: a change never restarts the stream. Digital
  with no decoder on the channel plays silence and offers Auto, never analog.
- **Decoded messages.** One card anatomy (protocol, time, title, optional text,
  fields, map, audio, transcript, JSON). Unknown JSON is humanised automatically
  (`temperature_C` → "18.4 °C"). *Why:* rtl_433 alone has hundreds of models.
- **Activity is the central panel.** One search field with typed suggestion chips
  (talkgroup, capcode, MMSI, frequency, name, anywhere), category chips, "With audio";
  columns are pinned searches; detail pane with related items and "Play
  conversation"; replay of auto-recorded audio with a player (speed, auto-next; live
  audio pauses while replaying); transcript slot ready for future auto transcription;
  pause with "N new" count; keyboard navigation.
- **Search is allowed in Activity.** The early "no text filters" rule applies to the
  rest of the UI; Activity search is explicitly wanted.
- **Mock spectrum covers every decoder.** Realistic EU/Brittany frequencies:
  FM broadcast 88–105 MHz (audio only), airband AM voice 118.1 (carrier only while
  keyed) and continuous ATIS, ACARS 131.525/.725/.825, VDL2 136.725–136.975, APRS
  144.800, 2 m voice, marine ch 16/12, POCSAG 160.450, NFM, DMR 161.150, AIS A/B,
  P25 163.0875 (encrypted), LPD 433.075, ISM 433.92, PMR446 ch 1/3/8, an undecoded
  pager network at 466.025, LoRaWAN 868.1, ISM 868.3, wM-Bus 868.95, Meshtastic
  869.525, ADS-B 1090 (dense 2 MHz pulses). The Tuner and palette know these
  channels (`acars`, `vdl2`, `tower`, `guard`, `wmbus`, `p25`, `fm`). *Why:* test the
  UI against every kind of emission, not just a few VHF signals.
- **Tuned card reworked (one anatomy for every signal type).** The old card was tall,
  repeated the Listen meter, buried the useful bit in a box inside the card, had no
  frequency and no actions. Now:
  header (type icon, protocol + mode, live state with call timer, frequency, 5-bar
  signal glyph; level, SNR and decoder in its tooltip) → a "now" block whose content
  depends on the kind → up to two earlier items (four in the panel variant), with
  inline play for recordings → actions (Play last / Replay, Map for fleets and APRS,
  Activity, Save, Pin; Identify for unknown signals).
  Kinds: *call* (talkgroup, radio, live transcript, encrypted state with a lock and
  no play), *tx* (analog voice: live timer and level, or the last transmission with
  its transcript), *count* (AIS, ADS-B: number in range, latest or nearest, message
  rate sparkline), *msg* (pager, ACARS, VDL2, APRS, Meshtastic, sensors: who/what in
  bold, the message in full up to 3 lines, readings as chips), *audio* (broadcast FM,
  no decoder), *unknown*. The card is a fixed 320 px wide and grows to fit its
  content, never past three lines of message text, so it works for every type; anything wider (maps, tables) stays in
  Map or Activity.
- **Card and Activity refinements (owner review).** Card: no more "Talkgroup / TG
  2081 / → TG 2081" triple; the talkgroup is the title, the radio the line below. The
  call timer lives in the state line, not as a red number (red read as an error).
  Earlier rows are shorter and no longer truncate. Actions sit on one row (primary +
  Activity + icon-only Save and Pin). The inner box has no border; the level bars are
  solid. Activity: the play button's focus ring sits on the circle, filter chips wrap
  in the drawer instead of running off the edge, the player bar wraps its speed /
  auto-next / close group so the time no longer overlaps, and "Recording all audio" is
  a quiet pill with a red dot instead of a red outline.
- **CTCSS and DCS tones are first-class for analog voice.** Shown as a chip on the tuned
  card (`CTCSS 88.5 Hz`, `CTCSS 77.0 Hz · code 4` on PMR446, `DCS 023 normal`), in the
  Activity row subtitle, in the spectrum labels, and in the raw event (`ctcssHz`, `dcs`).
  Activity search understands `88.5`, `ctcss 88.5`, `dcs 023` as typed filters. Listen
  shows "Tone squelch · CTCSS 88.5 Hz detected" with a switch to open only on that tone.
  Mock: NFM 160.625 (88.5), PMR446 ch 1 (77.0), NFM 161.425 (DCS 023N), 2 m repeater
  145.6375 (123.0). *Why:* owner request; tones identify users sharing a channel.
- **Map board, first pass.** The canvas cannot run MapLibre or fetch tiles, so the board
  draws a live 2D mock in the intended style with a simplified Brittany / Channel
  coastline (illustrative geometry, not survey data). Drawn:
  - *Layers* chip island at the top (Aircraft, Vessels incl. aids to navigation, APRS,
    Mesh, ACARS position reports) with counts; *Overlays* menu: range rings, coverage
    (furthest reception per bearing, ADS-B and AIS), trails, labels, mesh links by SNR.
  - *Glyphs:* aircraft as plane shapes rotated by track and coloured by altitude
    (amber → phosphor → white, legend bottom right); vessels as hulls rotated by course,
    a dot when moored; AtoN diamonds; APRS dots, weather stations as squares; mesh
    hexagons with dashed links; ACARS/ADS-C reports as dashed amber diamonds labelled
    with their age. Positions move by dead reckoning; trails fade.
  - *Interaction:* drag to pan, scroll or double-click to zoom around the cursor,
    hover tooltip, click to select. The selection panel (right) shows fields, distance and
    bearing from the station, source decoder and freshness, Follow and Activity.
  - *Station:* pulsing marker; approximate state (tweak `location`) shows a dashed
    amber area and a "Station location is approximate · Set it" chip. The location
    panel offers pick on the map, browser location, coordinates or a Maidenhead
    locator, with a live parse and the privacy note.
  - *Replay:* timeline island with a last-hour histogram; scrubbing moves everything
    back in time; "Back to live".
  - *Tiles:* footer says which source is in use (tweak `tiles`: offline extract,
    online OpenFreeMap with "Download for offline", or downloading with progress) plus
    © OpenStreetMap.
  In C · Immersive, Map replaces the spectrum backdrop; Tuner, Receiver and Listen stay,
  the tuned card hides.
- **Map: decisions before design (owner, 2026-10-10).**
  - *Station location:* core has none today (no lat/lon in config, readsb runs without
    `--lat/--lon`, no GPS on the Pi). Order of sources: a location set once and stored
    in core (pick on the map, type coordinates or a Maidenhead locator, or "use this
    browser's location"; also asked on the Pi first-boot page) → an estimate from what
    is received (centroid of decoded positions, shown as approximate) → USB GPS via
    gpsd later for the portable receiver. Never sent anywhere; readsb gets it too.
  - *Backend:* MapLibre GL JS with our own style (vector tiles, WebGL). Tiles both ways:
    a regional Protomaps PMTiles extract served by core (works offline, no provider sees
    the location) and OpenFreeMap online until the extract is downloaded, with the UI
    saying which is in use. Glyphs generated from D-DIN and Noto Sans, served by core.
    OSM attribution kept, discreet.
  - *Look:* minimal, the spectrum's language: ink land, darker sea, thin phosphor
    coastlines, faint graticule, few labels; the data dominates.
  - *Content:* everything that has a position: ADS-B aircraft, AIS vessels and aids to
    navigation, APRS stations, weather and balloons, Meshtastic nodes and links, ACARS
    and ADS-C position reports; range rings, real coverage, trails, replay of the last
    hour.
- **Map refinement (second pass, 2026-10-10).**
  - *Mocks stay in Brittany.* The station is really in Toulouse, but the owner keeps
    the Roscoff mock on purpose: it exercises vessels and AIS, which Toulouse cannot.
    The complaint about the first pass was the invented geometry, so the coastline is
    now real: Natural Earth 10m (public domain) for the wide area and OSM coastline
    (ODbL) simplified to ~50 m in a box around Roscoff (Île de Batz, Bay of Morlaix,
    Bloscon). Place names sit at their real coordinates. Every vessel position and
    every point of its past hour was checked against that coastline: ferries and the
    Batz shuttle leave from a real berth and sit there before departing, and nothing
    crosses land during replay. The other boards keep their Brittany data.
  - *Controls respect the islands.* Layers moved from a top chip bar (which collided
    with the Tuner) into a rail on the right, under Receiver: labelled rows with counts
    and the altitude ramp, collapsing to icons under 1100 px. Overlays and a full
    legend open beside the rail. Zoom and recentre sit below it. Selection and station
    location panels open to the left of the rail.
  - *Timeline is a chip until used.* Bottom right: "Live" with a small activity
    sparkline. Opening it shows the hour histogram, scrubber and a play button (replay
    at 120×). While replaying the chip turns amber with the time and "Back to live".
  - *Labels never overlap.* Greedy placement by priority: selected and hovered, then
    traffic (nearest aircraft first), ring distances, places by rank, sea names. Each
    label tries six positions around its marker, avoids other markers, the shell's
    islands and the map's own controls, stays inside the frame, or is dropped. Ring
    distances move along their ring to a free spot.
  - *Dense spots.* Hover says "+N nearby"; a click on a cluster opens a small chooser
    instead of guessing. Touch uses a larger hit radius.
  - *Keyboard and touch.* The map is focusable: arrows pan (Shift for more), +/−
    zoom, 0 recentres, N / Shift-N walk through items nearest the centre, F follows,
    Escape clears. Pinch zooms around the fingers. A scale bar sits above the chip.
  - *Altitude ramp.* Five stepped colours that differ in lightness as well as hue
    (ground, 10 000 ft, FL200, FL300, FL400+), labels show FL or feet.
  - *Performance (mock).* Land, graticule, coverage and rings render into a cached
    bitmap with a 256 px margin and are only redrawn when the view leaves the margin or
    the zoom changes; the land is one path with per-ring culling; trails are three
    fading segments instead of a gradient each; text widths are cached; ~30 fps when
    idle, full rate while interacting, nothing while the tab is hidden. *Real build:*
    MapLibre gives GPU layers, tile cache and symbol collision for map labels; we still
    own interpolation between reports, the traffic label priority, hit testing for
    clusters and the trail buffers (a GeoJSON or custom layer fed from them).
- **Spectrum tags and narrow windows.** Signal tags no longer overlap: the tuned
  signal and the strongest signals place first, others move up a row, drop their
  detail, or hide (the signal stays clickable). Band names yield to saved-frequency
  tags. The hover readout moved into the frequency axis, out of the tags' way. Below
  1100 px Activity opens full width instead of disappearing (it was hidden with the
  tuned card), and below 1180 px the dock goes icon-only and sits right of Listen.
- **Command palette (⌘K), first pass.** One field that understands intent, not just
  command names:
  - *Tune:* the Tuner's parser (MHz, kHz, `+25k`, channels, saved names); bare digits
    also offer the talkgroup, 7 digits a capcode, 9 digits an MMSI.
  - *Tune is visible and paste-friendly:* "Tune to a frequency… (T)" is the first
    suggestion and opens a Tune scope (recent tunes, saved). Pasted text is
    understood: `161.150.000`, `161 150 000`, `446,00625 MHz`, `161150000` (Hz),
    `Freq: 118.700 MHz AM` (mode applied), a trailing bandwidth (`12.5 kHz`). The
    tune row shows the frequency large. Command words (`gain 30`, `step 6.25k`) are
    never read as frequencies. *Why:* owner feedback — setting a frequency is the
    most common thing to do, so it must be obvious, not just possible.
  - *Set with a value:* `gain 30` (snaps to the nearest step in the gain table),
    `sq 90` (read as −90 dB), `bw 25k` (checked against the mode's range), `vol 60`,
    `rate 2.048`, `step 6.25k`, `am`, `amber`.
  - *Act:* "Play the last call on TG 2081" opens Activity on that talkgroup and plays
    the newest finished recording; show capcode / MMSI / frequency; search Activity
    for anything as the last row.
  - *Nested scopes:* Mode, Bandwidth, Step, Gain, Sample rate, Squelch, Volume, What you
    hear, Level control, Direct sampling, Waterfall palette, Saved, Save, Go to,
    Decoders, Shortcuts. The scope shows as a chip in the field; Tab or Enter opens it,
    Backspace or Esc goes back. The cursor starts on the current value. Deep search
    finds scope values from the root ("amber" → Waterfall palette › Amber).
  - *Live preview:* the highlighted choice is applied to the real view (spectrum,
    islands, waterfall) under a light scrim; Enter keeps it, Esc reverts. Effect bar
    shows `Gain 28.0 dB → 32.8 dB`. Anything with hardware or stream side effects is
    "On Enter" only, never previewed: Bias-T (with a warning), sample rate (clients
    reconnect), direct sampling, listen, record, save.
  - *Ranking:* empty field shows Suggested (context: save this frequency, play the
    talkgroup heard here, everything on this frequency), Recent (frecency), Saved, then
    All commands. Typed results are grouped Tune / Commands / Activity, groups ordered by
    best match; exact intents always win; usage boosts the score.
  - *After running:* the palette closes and a toast confirms with Undo (patch-based
    commands). Copy frequency and copy deep link are commands too.
  - *Shortcuts shown on rows:* `[` `]` step, `M` mode, `S` save, `B` saved, `L` listen,
    `R` record, `Q` squelch, `/` search Activity, `G` then a letter for views
    (S, A, M, C scanner, R), `?` shortcuts. Single keys only when no field has focus.
  *Why:* the operator's fastest path to everything, and the one place every setting is
  reachable by name. Previewing makes trying gains, squelch levels or palettes a
  matter of arrowing through them.

- **Recordings, first pass (2026-10-10).** Owner brief: very important, super refined,
  super simple, clutter free. Settled with the owner before drawing:
  - *What it is:* Activity is **what happened** (every call, auto-recorded, expires after
    the retention period); Recordings is **what you kept**. Three ways in: **Keep** a call
    in Activity (star in the detail header, `S` on the focused list; a small star marks
    kept rows), **Record** in Listen, and **IQ capture**. Kept items never expire.
  - *IQ captures are designed now, built later:* a kept item kind with its own row (amber
    `IQ` tag, centre frequency and span) and a thumbnail where time runs left to right and
    frequency bottom to top, so trim works the same as on audio. Playing one is **play as
    source**: the spectrum retunes to the capture, an amber "Playing capture · name · time ·
    Back to live" chip sits at the top centre of the shell, and audio and decoders run on
    the capture. The player bar turns amber and swaps close for "Back to live". Amber is
    the shell's "not live" colour, shared with Map replay.
  - *Placement:* the right drawer, same slot and width (420 px) as Activity, spectrum
    visible behind; full width below 1100 px and on a phone.
  - *Anatomy:* header (title, count, close), one search field (Activity's typed-chip
    model, scoped to kept items: Talkgroup, Frequency, Kind "IQ captures", Anywhere; it
    also matches names and notes), one list grouped by day, the shared player, one footer
    line. No toolbar, no filter chips. Rows reuse the Activity / tuned-card anatomy: type
    tile, name (or the automatic title), time, frequency + mode line, one line of note or
    transcript, play circle with the kept duration.
  - *Open in place, no second pane:* clicking a row opens it inside the list: waveform with
    two trim handles (drag, arrow keys, or `I` / `O` at the playhead; non-destructive,
    "Keeping 0:12 of 0:42 · Reset"), transcript or "Decoded in this capture" chips for IQ,
    Name and Note fields (the name's placeholder is the automatic title), then one action
    row: Play (shows the kept length when trimmed) / Play as source, Download, Copy link,
    and `⋯` (Tune to, Show in Activity, Remove / Delete). Arrows move a cursor; if a row is
    open the next one opens instead, so reading through is one key.
  - *Remove vs delete:* a kept call is *removed* (it goes back to Activity and expires
    normally); a manual recording or IQ capture is *deleted*. Both have Undo in a toast.
  - *Download:* audio as Opus (default) or WAV; IQ as SigMF (opens in SDR++ and GNU Radio)
    or the tuned channel's audio. Downloads are the trimmed part and say so.
  - *Storage:* one quiet footer line, "Kept 1.1 GB · calls expire after 7 days · 212 GB
    free"; when space is short it turns amber ("4.1 GB free · calls now expire after 2 days
    instead of 7"). It links to Settings › Storage. Tweak `storage` shows both.
  - *Live recording:* while Listen › Record is on, a red row at the top shows the
    frequency, a timer and Stop; the recording lands at the top of Today, highlighted,
    with "Transcribing…".
  - *Empty state:* one line on how to keep something, with "Open Activity" (tweak `view`).
  - *Keyboard (list focused):* ↑↓ move, Enter open/close, Space play, J / L ±5 s, K
    pause, I / O trim, Delete remove, Esc close.

- **Recordings polish (2026-10-10, issues found on the rendered canvas at 1440 and 390 px; fixes not yet re-checked visually).**
  An open row no longer repeats itself: the name and note become editable in place
  (the name's placeholder is the automatic title; a chevron or the type tile closes it)
  instead of a separate Name / Note form. Audio rows lose the second Play button (the
  row's play circle is the one control; it shows the kept length when trimmed); IQ
  rows keep one amber "Play as source" because the action needs words. Download and
  Copy link carry icons, and Copy link confirms in place. Nothing opens by default in
  the shell (the board's `openFirst` tweak shows the open anatomy), and an opened row
  scrolls into view. The player is one 60 px line that never wraps; for a capture it
  turns amber and its close button is "Back to live" (no second button). The shell
  draws a thin amber frame around the stage while a capture plays, so live vs capture
  is obvious beyond the chip; the chip truncates and moves below the islands on a
  phone. IQ frequency labels sit on small plates at the right edge; capture contents
  carry units ("41 messages").

- **Corner radius and border system (2026-10-10).**
  One small scale replaces the ~14 ad-hoc radii (1–22 px): **12 px** for floating
  islands, drawers, panels, popovers and menus, the palette dialog, toasts and the dock;
  **8 px** for list rows, cards and inner surfaces inside panels, the player bar and
  search fields; **6 px** for buttons, inputs, segmented controls, type tiles and icon
  squares, filter chips and menu or dropdown items; **4 px** for small tags and badges
  (IQ, protocol, status badges up to 22 px tall), reading chips, kbd and inline tokens.
  Full pills become 6 px; circles (width = height) stay round, and values of 3 px or
  less (meter tracks, bars, progress lines, hairlines), slider thumbs and toggle-switch
  tracks keep their shape. Nested corners are concentric: an inner surface inset by
  padding p inside radius R uses max(R − p, the next smaller step) and never exceeds its
  parent (segmented control 6 → segments 4; card 8 → inner blocks 6; Map rails 12 with
  4 px inset → buttons 8). Asymmetric radii scale with their parent (Recordings trim
  handles 6/2). The same values apply to radii built in JS (Tuned card, Messages feed).
  **Borders.** Every border and divider is 1 px; 2 px is reserved for keyboard focus.
  Colour comes from five phosphor-alpha tiers so edges sit right on glass: *hairline*
  `rgba(123,236,199,.08)` for dividers, separators and inner-surface edges; *edge* `.14`
  for the outer edge of islands, drawers, the dock, menus, popovers, toasts and cards;
  *control* `.18` for the resting border of outlined controls (chips, outlined buttons,
  fields, kbd), replacing the opaque `#2c443b` that made controls read as dark boxes;
  *strong* `.32` for hover, selected and cursor rings; *accent* `.55` for active toggles,
  pressed chips and focused fields. Amber (not live) and red (recording, destructive)
  use the same alphas of their own colour. Rows and cards show state with an inset ring
  (`inset 0 0 0 1px`, no layout shift); controls use a real border. A filled chip drops
  its border (kept transparent so nothing moves). **Focus** is one style everywhere,
  `outline: 2px solid #7becc7; outline-offset: 2px` on `:focus-visible` (inset −2 px only
  where an outline cannot sit outside: the map canvas, Activity columns, the Recordings
  list); play circles and trim handles keep the double-ring variant, now always accent;
  text fields show focus with the accent border. **Glass edge:** every floating surface
  (islands, dock, drawers, menus, popovers, the palette, toasts, chips over the spectrum
  or map) carries the same top highlight `inset 0 1px 0 rgba(255,255,255,.08)` plus the
  edge tier; non-floating cards and inner surfaces get none. **Dashed** lines only mean
  something: the "Add a column" drop target, the approximate station area and ACARS
  report diamonds on the map, the squelch threshold and the map's range rings; mesh
  links became solid. Dividers are a single hairline, never doubled.
  **Approved by the owner (2026-10-10)** after comparing on C · Immersive. The previous
  values are in the git history of `docs/web/canvas/`.

- **Shell directions A and B removed (2026-10-10).** A · Instrument and B · Console were
  deleted from the canvas; C · Immersive now sits alone at the top. Their last versions are
  in the git history of `docs/web/canvas/` (`Main.dc.html`, `Console.dc.html`).

- **Recordings polish accepted (2026-10-10).** Fine for now; a later repolish pass is
  expected.

- **Settings, first pass (2026-10-10).** Owner brief: lots of settings in a project like
  WaveKit, more with every release; must never feel cluttered and must scale. Researched
  beforehand: an inventory of every setting core has or the boards imply (about 110
  station settings, ~15 personal preferences, ~8 per device, ~30 deploy-only) and how
  VS Code, macOS, Home Assistant, Linear, Jellyfin, Grafana and SDR++ handle large
  settings surfaces. Settled with the owner before drawing:
  - *Who configures:* a one-owner station. Anyone else only listens and keeps their own
    layout. No "station vs you" split in the UI for now.
  - *Scope:* this is the web UI. Everything core needs went to [CORE-GAPS.md](CORE-GAPS.md).
  - *One registry, three doors.* Every setting is declared once (core and each decoder,
    with UI hints) and shown in three places: the Settings drawer, the islands ("All
    receiver settings", "All audio settings" open the drawer at that section), and ⌘K
    (Settings is a Go to destination, `⌘,`). Nothing exists only in one place.
    *Why:* settings that live only in context can't be searched or audited; settings that
    live only on a page pull you out of the receiver.
  - *Configuration, not content.* Settings holds configuration. Things you curate stay
    where they live (saved frequencies in the Tuner, Activity columns and pinned searches
    in Activity, kept recordings in Recordings); Settings only links to them.
  - *Eight groups:* Station (name, location, region, callsign; set once, used
    everywhere), Receiver, Audio, Decoders, Recording & storage, Map, Display, System.
    Display ends with a small "On this device" block (density, tuned card position,
    motion), the only settings that do not sync, with a note saying so.
  - *The drawer:* the Activity / Recordings slot, 560 px wide, spectrum visible behind so
    live settings show their effect (the waterfall colours change behind the drawer).
    Header (title, "N changed" chip that filters, close), search, then a 140 px rail of
    group names that scroll-spies one long page; Decoders rows open a decoder page with
    a back arrow. Full width below 1100 px.
  - *Search first:* matches names, descriptions, aliases ("sql" finds squelch, "dongle"
    finds the source), values and option names. Results are editable rows with a
    breadcrumb (`Audio › More`). Typed filters become chips: Changed, Restarts something,
    Touches hardware, Locked. Search always opens "More" folds.
  - *The row:* label, one line of help, control on the right (wraps under the label when
    narrow). A phosphor bar marks a changed value, and "Reset to …" appears on hover or
    focus. A `⋯` menu holds Reset, Copy link (`/settings/<id>`), Copy as YAML. A circular
    arrow next to the label means the change restarts something, a plug means it touches
    the hardware; the tooltip says what exactly. Locked values (env or deploy) show a lock
    and "Set by WAVEKIT_REGION · change it in the environment" instead of a control.
  - *Disruptive changes wait for Apply.* A change that restarts a decoder, reconnects the
    source or touches the hardware is not applied on its own: the row turns amber
    ("Waiting for Apply · Restarts every decoder", with Undo) and an amber Apply bar at the
    bottom batches them ("2 changes waiting · Restarts every decoder, turns on antenna
    power · Discard / Apply"). Everything else applies at once. Amber stays the shell's
    "not live" colour. Warnings sit inline ("Above 2.4 MS/s the Pi link may drop samples").
  - *Progressive disclosure per section:* about five essentials per group, the rest
    under "More · N". No global advanced mode. *Why:* Home Assistant is retiring exactly
    that switch because it hid unrelated things.
  - *Decoder pages, generated:* each decoder declares its settings; its page shows a
    header (tool and version, Running / Idle / Stopped / Off), Starts (Auto / Always / Off,
    applied at once; Enabled on an older core), its essentials and More,
    then Status (running for, messages, last message, the last error) with Restart and
    Show log. Station identity is never copied: ADS-B shows "Station location · Roscoff ›",
    APRS "Callsign · Not set ›", Meshtastic "Region · EU 868 ›". Widgets are a fixed set
    (switch, segmented, select, stepper, slider, text, secret with Reveal, frequency list,
    toggle chips, link, read-only, buttons); anything else is a design decision.
  - *Errors and save state:* an invalid value shows a red message under the field and is
    not saved (mock: the Meshtastic channel key, the callsign format). If the WaveKit is
    unreachable, an amber banner says changes stay here, rows show "Not saved yet · Retry".
  - *Phone:* the drawer becomes full screen; search and the eight groups (each with a
    one-line summary of its current values) come first, and a group pushes in as its own
    screen. Board: Settings on a phone.
  - *Never in the UI:* `extraArgs`, internal buffers, injected sample rates, debug paths.
    They stay in YAML.
  - *Board tweaks:* `scenario` (normal / pending / offline), `storage` (ok / low),
    `openAt` (deep link to a group, a decoder page or one row, which pulses), `layout`
    (drawer / phone).
  First render check found bare switch knobs (no track) and text fields dropping under
  their label; both fixed in the polish pass below.

- **Settings polish (2026-10-10, dedicated review pass, checked rendered at 1440 px and on
  the phone board).**
  - *Row grid:* label, control, `⋯` in three columns, so every control sits on one right
    edge. Compact controls (switch, select, stepper, link, buttons, read-only, short
    segmented) stay on the label line and are centred on label plus help. Text, secret,
    frequency lists, chips, sliders and segmented controls wider than 184 px (150 px on a
    phone) go full width under the label on purpose. Notes (waiting, error, warning,
    locked) take their own full-width line; errors sit under the field.
  - *Changed and pending:* "Reset to …" is a quiet grey inline link after the label
    (phosphor on hover, shown on hover or focus, always on touch). The changed bar is
    2 px with 14 px insets. Waiting and not-saved rows also get an amber tint and an
    inset ring at .14. Resets carry units ("Reset to 2.4 MS/s").
  - *More fold:* closed, one row "10 more · Direct sampling, Offset tuning…"; open, a
    small MORE heading with a hairline and "Hide". "On this device" ends Display, after
    More.
  - *Rhythm:* one 16 px left edge for headings, rows, cards and folds; groups separated by
    a hairline and 26 / 22 px.
  - *Rail:* scroll-spy switches at 30 % of the height and settles after scrolling; a rail
    click locks the spy while it scrolls, long jumps are instant.
  - *Search:* "Narrow down" placeholder once a filter is set; the first filter suggestion
    shows ↵ and reads "Show only …"; result count as a small uppercase label.
  - *Decoders:* tool names pass contrast (#758b81); page header on two lines (tool, then
    where) above a hairline; the fault box has an icon and says "Fix the key above, then
    start it again"; the button reads "Start again" when stopped.
  - *Storage meter:* thin segments stay visible, Free is an outline swatch; when space is
    low it adds "Change the limit", which deep-links to "Use at most".
  - *Apply:* warnings show together with "Waiting for Apply" (3.2 MS/s); the bar rises in;
    the toast is just "Applied N changes"; warning toasts get an amber icon.
  - *Accessibility and motion:* the row menu focuses its first item and closes on Escape;
    placeholders, selection, caret and scrollbar themed and in contrast; 44 px targets on
    the phone; motion limited to menu and row rise, toast slide and the switch knob, all
    off under reduced motion.
  - *Not checked rendered:* the `openAt` and `pending` tweaks themselves (same code paths
    were exercised by hand), Escape on the row menu, the islands' "All … settings" links,
    upward rail jumps.
  - *Owner to decide:* (1) steppers and selects stay inline on a phone, which squeezes
    some labels to two lines; or make them full width there. (2) The changed marker is a
    2 px left bar as recorded; a dot by the label would be quieter. (3) Which segmented
    controls go full width is decided by measured width; it could be a per-setting hint
    instead. (4) "N changed" counts saved changes only; waiting ones show in the Apply bar
    and the rail dots.

- **Scanner, decisions before design (owner, 2026-10-11).** Grounded in what scanner S1
  provides on main (discoveries with a confidence ladder, identify in the tuned span,
  sweeps that take the tuner with consent, occupancy history, listen in window) and the
  plan (S2 channel tier: parallel trials, "classified", CTCSS, analog recordings; S3
  listen-scan; S4 hardware acceptance). Settled with the owner before drawing:
  - *Purpose:* the Scanner view is **discovery** (what is around me, found over time, by
    watching the tuned span or sweeping bands). **Identify is an action, not a page**: on
    any signal, from the tuned card, a right-click, ⌘K or `I`. Classic listen-scan (S3) will
    be a later mode of the same view ("Scan a list"); not drawn, no placeholder.
  - *Placement:* the right drawer (Activity's slot, 420 px, full width below 1100 px), plus a
    **band strip** docked top centre over the spectrum while a scan covers more than the
    visible span: whole range, hops with the current one lit, 24 h occupancy heat, excluded
    ranges hatched, a bracket for the visible span, discovery ticks (solid decoded, hollow
    maybe, pulsing active); click a tick to tune.
  - *Sweep vs operator:* consent first (the composer states the cost in amber: "Takes the
    receiver · pauses ADS-B, AIS and 3 others · live audio follows the scan"), a visible hold
    while it runs (Tuner island: "Scanner has the receiver · Marine VHF · hop 7/44 · Pause ·
    Stop"; Listen: "Following the scan"; paused decoders say why). Tuning anyway just works
    and pauses the sweep: "Scan paused · you tuned · resumes in 58 s · Resume now · Stop".
    Running sweep = phosphor with a scan glyph (it is live); paused = amber (not live).
  - *Scan setup:* presets plus a live preview, not a job manager. Chips: This span, the
    region's band plans, a custom range; preview line ("Sweeps in 8 s · catches a 5 s call
    94 % of the time"); core's plan issues inline; More holds sensitivity, hold on activity,
    protocols, record calls, exclusions, stop after. The button says what it does ("Start ·
    takes the receiver"). A jobs list appears only when several jobs run (CLI / API).
  - *Discoveries list:* typed-chip search like Activity, sort (Last heard, Frequency,
    Confidence); rows with protocol tile, frequency, protocol + identity, confidence, last
    heard or a live dot, lock when encrypted, star when kept. Confidence in words: "Heard",
    "Maybe DMR", "Likely DMR" (S2), "DMR" with a check; caps and failure reasons on the second
    line. A row opens in place (like Recordings): why that confidence, identity chips, a 24 h
    activity strip with the last transmissions (playable when recorded), label and note in
    place, actions Listen (tunes first if needed), Save frequency, Identify again, `⋯` Keep,
    Ignore, Delete, Copy. Footer stays honest about coverage ("Nothing found in 12 min of
    scanning (91 % covered)").
  - *Auto band map = discoveries.* Discoveries tag the spectrum as a third, quieter tier
    under saved-frequency tags (bright when active, dim when heard in the last hour, "DMR ·
    CC 1"), with the existing yielding rules. Display › "Discoveries on the spectrum: All /
    Decoded only / Off". Saving a discovery creates a linked saved frequency (name, mode,
    bandwidth, tone prefilled); Ignore is core's lockout and hides the tag. This answers the
    open "auto band map" question.
  - *Identify in the tuned card:* waiting (countdown to the 15 s timeout) → one row per
    decoder trial with outcome words (Trying, Decoded, No sync, CRC errors, Timed out,
    Skipped (busy), Needs S2) → measured line ("12.5 kHz wide · SNR 18 dB · 30 ms bursts").
    Outcomes: identified (the card becomes that type's card, Save / Open in Scanner), maybe
    and unidentified ("Try for longer", 60 s), artefact answered at once ("This is the
    receiver's own centre spike", "A mirror image of 162.400"), blocked by a sweep ("Pause the
    scan and identify"), interrupted ("Stopped · you tuned away"). Every result becomes or
    updates a discovery. Never moves the receiver.
  - *Untrusted axis:* when core reports `tuningTrust: unverified`, the axis and discovery tags
    dim with a "Frequencies unverified" chip.
  - *Stages and access:* S1 drawn as default; a `stage` tweak shows S2 (Likely, CTCSS,
    analog playback, parallel trials). Full controls are drawn; a web build shipping before
    browser access lands would be read-only like the CLI Scan view (list, detail, band strip).
  - *Boards:* Scanner (drawer, tweaks `state`, `openFirst`, `stage`), Identify (every
    identify state of the tuned card), wired into C · Immersive. Mock stays in Brittany.

- **Shell grid, Scanner composer and theming (owner, 2026-10-11, after the first Scanner
  build).** The owner found the first Scanner pass thin (no visible way to choose the bands,
  nothing to choose what to detect) and the shell loose (tuned card and drawers off the grid).
  Settled before drawing:
  - *One shell grid:* a single 16 px gutter. Tuner top-left, Receiver top-right, Listen
    bottom-left, dock bottom-centre, tuned card home bottom-right; every bottom edge on one
    baseline.
  - *Drawers overlay, full height:* Activity, Scanner, Recordings and Settings float over
    the plot's right side from the top gutter to the bottom gutter. The plot stays
    full-bleed; only the Receiver island and the tuned card slide left to clear the drawer.
    One width for all of them, never resized by hand (owner, 2026-12-30; see "Layout: rails and stage"). (A
    "dock + reflow" version, where the plot shrank to the remaining width, was built and
    dropped by the owner the same day: pushing the whole tuner felt worse.)
  - *Dock:* Spectrum · Activity · Scanner · Recordings │ Map │ Search · Settings. Map is the
    only entry that changes the main view, so it stands alone. "⌘ K" becomes a magnifier;
    the shortcut shows in its tooltip only.
  - *Tuned card moves:* drag by its type tile; on release it glides to the nearest anchor of
    the free plot area (corners and edge mid-points that do not collide with islands), never
    over an island or the drawer, remembered per client; arrow keys on the focused handle
    move between anchors. This replaces the "anchors + Pin" proposal; Pin is not planned.
    A chevron minimises the card to one line (tile, frequency, protocol and identity, live
    dot); it still drags, and the state is remembered.
  - *Scanner, where:* a band ruler in the composer shows the region's band plans in lanes
    (Marine, Amateur, PMR / land mobile, Pagers, ISM, Air), zoomable, with the tuned span and
    ranges held by always-on decoders marked. Click segments to add several bands, drag empty
    ruler for a custom range. A range list below gives each range editable edges, hops,
    protocols and "Skip a part" (exclusions, hatched on the ruler). Shift-drag on the spectrum
    offers "Scan this range". Core's job contract already takes several ranges, per-range
    protocols, band plans and exclusions.
  - *Scanner, what:* protocol chips per range, prefilled from the band plan, toggled per
    range; the preview adds "Looks for: …"; "Just find signals" turns decoding trials off for
    the fastest sweep. Watching the tuned span gets the same "Looks for" row. More keeps only
    sensitivity, hold, record calls and stop after.
  - *Theming:* semantic colour tokens across every board. Light mode is a true light shell
    (its own light-glass recipe) while the spectrum and waterfall stay a dark instrument
    screen. Accents: phosphor (default) plus a small curated set (ice blue, violet, coral,
    mono), each checked for contrast in both modes and kept clear of amber ("not live") and
    red. Settings › Display: Theme (System / Dark / Light) and Accent.

- **Colour themes, second pass: grounds, paper light, ⌘K (owner, 2026-10-11, evening).**
  Brainstormed one question at a time, then drawn; tokens in
  [THEME-TOKENS.md](THEME-TOKENS.md) v2.
  - *Three axes:* Theme (System / Dark / Light) stays, plus a **Dark ground** (Ink, Graphite,
    True black) and a **Light ground** (Paper only for now), so System knows what to use by
    night and by day. Rejected: one Ground list replacing Theme (System would need a second
    "at night use…" setting) and fixed theme bundles.
  - *Paper:* warm cream ground, warm brown-black ink, warm hairlines, soft warm two-layer
    shadows, no grain (it reads as noise on a spectrum). Islands are near-opaque sheets (96 %)
    with no glass top highlight; frosted glass looked washed out over a light plot.
  - *Everything light on Paper,* spectrum, waterfall and Map included, with **no "dark plot"
    option**. This withdraws the v1 rule "the plot stays a dark instrument screen" and its
    forced-dark scopes: the plot follows the ground. A dark plot means a dark ground.
  - *Ink takes its tint from the accent:* phosphor keeps today's green-black byte for byte; ice
    navy-black, violet aubergine-black, coral plum-black, mono slate. Graphite (neutral grey)
    and True black (pure `#000` plot, near-black islands, neutral hairlines) are the untinted
    choices. Accents keep their five names on every ground with tuned values; no blocked pairs.
  - *Waterfall colours:* **Match accent** (default) builds the ramp from ground + accent, so
    trace, fill and waterfall never disagree (the pink-trace-over-green-waterfall problem).
    Amber, Mono and Classic (SDR++-style heat) stay as explicit choices, each with a Paper
    variant. The palette called "Phosphor" is gone (Match accent with phosphor is the same
    ramp), which also ends its name clash with the accent. On Paper strong signals are the
    darkest marks; three Paper ramps are on the Spectrum board (`paperRamp` tweak a/b/c), a is
    the default and the agents' pick (weak carriers stay pale accent; b shows noise as grain,
    c makes weak signals look disabled). **Owner to confirm by eye.**
  - *Map on Paper* is a nautical chart: pale grey-blue sea, paper land, thin ink coastline, a
    faint shallow-water band. On dark grounds the map follows the ground. AIS vessels moved to
    teal so they no longer sit next to the ice accent.
  - *Settings › Display* (On this device): Theme, Dark ground (three preview tiles: plot,
    island, accent trace), Light ground (Paper tile), Accent (swatches previewed on the current
    ground), Waterfall colours (four ramp strips). The old "Waterfall palette" row is gone. Only
    the ground the Theme pick uses is shown; System uses both, so it shows both (owner, same
    evening).
  - *⌘K fix:* "theme" found nothing because the palette kept its own hard-coded settings list.
    Now Theme, Dark ground, Accent and Waterfall colours are palette scopes with live preview,
    Esc revert and undo, and **every setting** in the Settings registry is a palette row
    ("Label — Group", Open in Settings ›) that opens the drawer on that row and highlights it.
    On the canvas the palette holds a copy of the registry; the real app has one shared
    registry.
  - *Smaller fixes:* JSON numbers no longer use amber (reserved for "not live"): keys text-3,
    strings text-soft, numbers accent, literals text-4 italic. Sticky headers in Activity,
    Recordings and Scanner sit on the sheet on Paper. Paper text-4 lightened to `#72675a` so it
    stays distinct from text-3.

- **Polish pass: shell, quiet outlines, Scanner (owner, 2026-10-11 late session, approved in chat
  one question at a time).**
  - *Views and drawers:* Immersive keeps a `view` (Spectrum | Map) and a `drawer` (none |
    Activity | Recordings | Scanner | Settings) apart. Drawers open over either view and stay
    open when the view changes (owner: "we'll revisit later if needed"); closing one returns to
    the view that was up. The dock shows both selections.
  - *Tuned card:* default anchor "above Listen" (left-aligned with Listen, one gutter above,
    follows Listen's height); it stays when the Receiver expands and shows on the Map too.
  - *Settings:* "Tuned card position" learns "Above Listen"; a tidy pass over every group
    (owner had no specific complaint: "just tidy it").
  - *Quiet outlines* (THEME-TOKENS §5.1): selected = fill and accent text, no chip has an
    outline (owner chose the most minimal option); keyboard focus = 1.5 px neutral ring
    (`--wk-focus`, ink .55) on `:focus-visible` only; clicked fields get a neutral line, never
    accent; no rings on rows, panes, swatches (a check mark instead) or idle controls; the
    Settings jump-to highlight is a fill that fades in about 1.2 s.
  - *Scanner words:* Pause = the scan keeps the receiver and the decoder hold until you tune
    (core today); Stop = everything back. Tuning during a scan pauses it and shows "Scan
    resumes in 42 s · Stay here"; core should hold that countdown while audio plays (CORE-GAPS,
    owner wants the best implementation). Skip = this scan, Ignore = always (also out of
    sweeps, core gap), Save = saved frequency; Keep folds into Save.
  - *Scan a band:* sweeps only (Watch here moves to the tuned card and the Now block). Presets
    first, nothing preselected; one preset list (yours first, then built-ins for the region),
    "Save as preset", stored in core. Overlapping presets combine (shared stretch scanned once
    for both protocol sets). Ruler with an Add | Skip switch, zoom buttons and an overview
    strip, typed range rows, and a collapsed "Tuning" line per range (values chosen for you,
    each labelled with its source).
  - *While it runs:* compact status on the Tuner island (with Skip / Ignore / Save while
    holding on a hit), discovery ticks on the spectrum, live hit log in the drawer ("New
    only", ranges switchable mid-scan). Missing states drawn: first run, consent again, paused
    by another scan, source down, no hardware, finished, disk low, read-only.

- **Default look: True black + Mono (owner, 2026-10-11 late).** Dark theme defaults to the
  True black ground with the Mono accent; the light theme (Paper) defaults to Mono too. The
  waterfall stays on Match accent, so it is greyscale by default (owner chose it over Classic
  heat). The signal-W logo keeps its brand colour (`--wk-brand`: phosphor on dark, forest on
  Paper) whatever the accent. Ink + phosphor remains a choice and is exactly the v1 look.
  The web token system is now the global WaveKit design system: it moves into
  `packages/brand` and the Pi pages adopt it (see Next session).

- **Scanner UX review (owner, 2026-10-12, approved in chat; owner took every recommendation
  "to try it, revisit later if need be").** From a first-time-operator audit of the canvas v74
  Scanner: one fact said in five places while a scan ran, an unreadable band strip, "stop" meaning
  a hop, a button and two options, a 420 px composer that truncated its own band cards, and the
  channel step two levels deep.
  - *Scan a band is a planner sheet:* it drops from the top across the full window width (about
    55 % of the height; the waterfall stays visible below), opened from the drawer, ⌘K or
    Shift-drag on the spectrum; Esc closes; full screen on a phone. Presets in one chip row,
    a full-width ruler (band-plan lanes, one "your ranges" lane with numbered tags matching the
    table, names only where they fit), a range table (# · name · edges · channel spacing ·
    protocols · skips · ⋯) and a one-line footer (Options · "Full pass ≈ 10 s · 26 hops" · one
    amber consent line · "Start · takes the receiver"). Rejected: a wider drawer (the ruler still
    fights for height) and a dock view like Map (you lose sight of the air while planning).
  - *Channel spacing* is a column of the range table: a chip ("12.5 kHz", "12.5 + 6.25", "Any")
    with a multi-select popover and a custom value, prefilled from the band plan; faint channel
    ticks on the zoomed ruler. No speed hint: in WaveKit spacing sets the channel grid, hops and
    settle set the speed. Rejected: one job-wide step (wrong for Marine 25 + PMR 12.5) and hiding
    it. The Tuner keeps "Tuning step" (manual tuning); the planner says "Channel spacing".
  - *One running surface:* the band strip island is removed (board deleted). The Tuner hold row
    is the only status and control of a running scan (glyph, name, pass-progress line, current
    frequency, Pause, Stop; Skip / Ignore / Save while holding; a paused scan's Resume is also in
    the plan and drawer footers and the palette); clicking it opens the planner in running mode,
    which is the readable "where is it" (big ruler, current hop lit, discovery ticks, ranges
    switchable). The tuned card says only "Scanning · 146.9625"; Listen keeps "Following the
    scan"; the drawer keeps one count.
  - *Words:* no help paragraphs (tooltips and empty states instead); never "stop" for a hop; no
    hop count while running, only "26 hops" in the planner summary.
  - *Drawn details (agents' choices, owner to judge on the canvas):* clicking a band in a lane
    adds or removes that preset; rows sort by frequency so tags read 1, 2, 3 on the ruler; nested
    ranges shade their shared stretch; a dot marks spacing changed from the band plan, with a
    "Use the band plan" reset; Remove has Undo; the Options button carries a dot when anything
    differs from the defaults. Running mode: lanes Found · Hops · Your ranges, the current hop lit
    (amber when paused), switched-off ranges dimmed. The drawer's running block is one line with
    "Open plan"; the tuned card is one line while the scan passes through.
  - *Answer to "can we scan any band and decode anything?":* finding signals works anywhere the
    tuner reaches (about 24–1766 MHz); decoding only the trial protocols (FM/AM voice, DMR, P25,
    NXDN, YSF, D-STAR, dPMR, POCSAG, FLEX, APRS, ISM); AIS, ACARS, VDL2 and LoRa are dedicated
    decoders, not trials (core gap); one trial at a time until S2 is enabled.

- **Scanner second pass: the plan as a pane of the Scanner drawer (owner, 2026-10-12, approved in
  chat one question at a time; canvas v77).** The owner tried the v76 planner sheet and wanted "Scan a
  band" to feel like an extension of the Scanner panel.
  - *Shell pattern, "drawer + attached pane":* a drawer may grow **one pane to its left**, from just
    under the top island row (the Tuner including its scan hold row, and the Receiver) to just above the
    bottom row (Listen, dock), joined to the drawer with no seam: one outline, one × (the drawer's)
    closes both, the pane has its own Hide. Tuner, Receiver, Listen and the dock stay visible; the tuned
    card hides while the pane is open. Built as a generic slot in Immersive. Rejected: the drawer itself
    widening (at full height it collides with the Tuner and Receiver).
  - *Surface and performance:* while the pane is open, pane and drawer are opaque `--wk-surface` with no
    `backdrop-filter` (near-opaque glass without blur let labels and the map read through in dark
    grounds). Opening the pane adds no blurred surface over the waterfall; the running window moves by
    transform only, at the progress rate.
  - *Widths:* the pane attaches only when the shell can keep a full-height drawer with the Receiver
    clear of the Tuner (measured about 1164 px idle, 1196 px while a scan runs, not the 1100 px first
    proposed); a pane under 860 px shows the range table on two lines and scrolls the preset chips
    sideways with Save pinned. Narrower windows and the phone push the plan into the full-width drawer
    as a screen with "‹ Scanner".
  - *Running ownership:* the Tuner hold row is the only place with Pause, Stop, the current frequency
    and progress. The running pane has no Pause or Stop; its footer reads "Pass 3 · 62 % · full pass ≈
    10 s", with Resume once the scan is paused. Range on/off, protocols and skips can change mid-run and wait in an amber "N changes waiting
    · Discard · Apply" bar (core applies job edits at the next hop); edges and channel spacing are
    locked while running ("Stop to change edges"). The drawer's running block is only "Show plan / Hide
    plan", and its header "Scan a band" button hides while a scan runs.
  - *One-lane ruler:* running mode draws your ranges as numbered bars on the true frequency scale, the
    capture window as a bracket at its real width (2.4 MHz), the stretch covered in this pass lightly
    filled, skips hatched, discovery ticks above (solid decoded, hollow maybe, pulsing active; click
    tunes); amber when paused; no lane labels. Setup keeps the band-plan lanes above the same range
    lane and opens fitted on the region's VHF bands (118–174 MHz), never on an empty stretch.
  - *Tuned card:* hidden while the sweep moves; when the scan holds on a hit it is that signal's normal
    card with the state line "Held by the scan" (the frequency is already top right). Replaces "Paused ·
    the scanner has the receiver".
  - *Scanner drawer top:* header "Scanner · count · Scan a band · ×"; Watch here is one row (eye, span,
    a quiet "DMR, P25 +3" link to the protocol popover, toggle). The old block and its separate button
    are gone.
  - *Fixes from the audit and the owner's screenshot:* the discovery action row never wraps (⋯ pinned
    right, Identify again and Save frequency fall back to icons when narrow) and the ⋯ menu renders at
    the drawer root, inside the drawer, never clipped by the list. Recordings' Download and ⋯ menus got
    the same fix; Activity's narrow header and detail actions no longer overflow at 360 px. Protocol
    ids (`analog-fm`) no longer leak into the running plan. Mock skips say what already decodes them.
  - *Seen in the renders, left as they are:* the setup pane has empty space under a short range table
    (the pane is a fixed box, owner's sketch); with the Mono accent the selected "Scan a band" button is
    subtle (quiet selection rule); disjoint stretches (169 + 466 MHz) keep the segmented ruler with a
    break.

- **Activity wide mode: the columns pane (owner, 2026-10-12, approved in chat one question at a time;
  canvas v80).** Activity is the second user of "drawer + attached pane". The old wide mode (an overlay up
  to 1240 px between the island rows, columns plus a 380 px detail) is gone.
  - *What goes where:* the drawer stays exactly the narrow Activity (search, the All list, the detail
    pushed in with Back, the player). The pane to its left holds the pinned-search columns. An item picked
    in any column opens in the drawer and stays highlighted in its column. Rejected: the detail in the pane
    (no columns in this mode), and every list in the pane with the drawer as a detail-only surface.
  - *Opening:* a labelled "Columns" button in the drawer header (it replaces the widen icon; quiet
    selection like "Scan a band") and "Pin as column" in the search field, which turns the current search
    into a column and opens the pane. An empty pane says how to pin and offers what you hear most
    (talkgroups, channels, capcodes heard more than once) plus the preset columns.
  - *Remembered:* the pane's open state is kept per drawer and synced through core with the columns
    (CORE-GAPS, operator settings). Scanner's plan pane stays a task and is not remembered.
  - *Columns:* header with a drag grip (drag to reorder), the search's name, a count and ⋯ (Rename, Edit
    search, Move left / right, Remove). Edit search loads the column's chips into the drawer search, whose
    pin button becomes "Update column". A column scrolled away from the top holds its place and shows
    "↑ N new". ← / → move focus across columns and the drawer list. The drawer's search narrows every
    column. Up to five columns; default mock: TG 2081, Marine ch 16, Messages, Positions.
  - *Overflow:* columns are 280–420 px and fill the pane; with more than fit, the next column peeks in at
    the edge (52 px) under a fade with "+N" that scrolls one column (and "+N" on the left once scrolled).
    Scroll snap. The first draft put the fade over the last full column and hid its timestamps. Once
    scrolled, the previous column peeks in on the left the same way (its "+N" counts the partly hidden
    one too).
  - *Sideways swipes (owner's test in the canvas, v81):* a trackpad swipe over the cards must move the
    pane, not stop at the column. Rules for the real app too: a column list contains vertical overscroll
    only (`overscroll-behavior: auto contain`, `overflow-x: hidden`), the pane contains horizontal
    overscroll (no browser back-swipe); snapping is off while a swipe moves and comes back when it
    settles (a render mid-gesture, like a live list update, otherwise re-snaps and pulls the swipe back);
    the pane re-renders only when the swipe settles. Measured in the harness: before, a sideways wheel
    over a card moved the pane 0 px in 5 of 5 runs; after, every run lands on a column.
  - *Narrow windows and phones:* no pane and no push-in screen. The pinned columns become a chip row
    under the quick filters ("All · TG 2081 · Marine ch 16 …", with new-item counts) that switches the
    drawer's list; the Columns button hides.
  - *Shell:* the pane slot in Immersive is generic: each drawer declares whether it wants its pane, its
    label and whether it pushes in when narrow (Scanner yes, Activity no). Opaque, no blur, tuned card
    hidden while the pane is open, as for the Scanner. Recordings can use the same slot later.
  - *Canvas mechanics:* the drawer and the pane are two instances of the Activity board sharing one
    module-level store (the canvas runtime compiles a board's script once per page), so selection,
    playback and the feed stay in sync. The real app has one Activity state; this is a prototype device.
  - *Header:* next to the Columns button the recording state shrinks to its dot (the title says
    "Recording all audio"), because the full label truncated at 420 px.
  - *Performance:* no new blurred surface (pane and drawer opaque while open); only rendered columns hold
    rows, and the real app virtualises each column (the five-column cap bounds the work).
- **Scanner follow-ups (owner, 2026-10-12).** The attached pane "feels right, keep it". Consent to resume
  after a scan grew moved to the Tuner hold row ("Resume needs your OK" · "Resume and pause APRS" · stop);
  the Scanner drawer no longer holds that block. The quiet selected state of "Scan a band" in Mono stays.
  Mock gaps fixed: the shell keeps the planner's pass time and Options (Hold on activity off and Find
  only never hold; "Stop after 1 pass" finishes the scan, which leaves the Tuner row); ⌘K presets start
  with one row per range (names, spacing, protocols) and the skips for channels decoded elsewhere.

- **Band plans (owner, 2026-10-12; canvas v83–84).** One plan model for display and scanning; the
  canvas labels were US-shaped ("PMR / land mobile 136–174 MHz"), and in France "PMR" means PMR446.
  The owner's eight answers:
  1. *Country* comes from the station location (Roscoff → France), shown as Settings › Station ›
     Country with an override; with no location the coarse region decides. It replaces the Region
     row and picks the default pack. Meshtastic's region follows the country.
  2. *Packs are seeded, then verified:* built-in packs start from community CC0 files
     (Arrin-KN1E/SDR-Band-Plans) and are corrected against regulator documents (ANFR TNRBF, ECC Rec
     70-03, ERC Report 25); each band is *verified* or *community* until checked.
  3. *Fixed display groups, an open set:* Marine, Air, ISM / SRD, Pagers, Personal radio (CB, PMR446),
     Amateur, Land mobile, Broadcast, Other. Imported bands map to a group (unknown → Other); imported
     colours are only an off-by-default hint. New `--wk-grp-*` tokens (THEME-TOKENS §3.6, **proposed,
     owner to approve**): seven validated hues plus two neutrals, drawn only as swatches or 2–3 px edges
     beside a name, never alone. The hue-to-group assignment was searched so groups that nest (Land
     mobile around Marine, Amateur around ISM 433…) stay apart for colour-blind readers.
  4. *Import* by file (SDR++ JSON, SDR# XML, Gqrx CSV) or URL fetched once by core; "Check for update"
     is manual and shows what changes before Apply. No auto-update.
  5. *An ordered stack:* Your edits on top, then plans in the user's order (France over CEPT / EU
     baseline over imports); the higher plan names an overlapping band, gaps fall through.
  6. *A full band editor:* name, edges, group, mode / bandwidth / step, then More (scan spacing,
     protocols, skip by default with a reason, parent, hide) and a channel list with aliases. Edits
     apply at once with Undo (nothing restarts), as a layer with "Reset to France".
  7. *Provenance stays quiet:* source, licence, verified tick and community badge only in Settings ›
     Band plans and the band editor; lanes, Tuner and ⌘K show plain names.
  8. *The regional registry stays the verified layer:* a band or channel linked to a registry row is
     what earns the tick; core's registry spec is untouched.
  - *What the canvas shows:* Settings › Station › Country and a Band plans page (stack with grip, switch,
    provenance and ⋯; Import sheet with preview and group mapping; nested band list with group chips and
    search; band editor), ids `bandplans`, `bandplans:<band>`, `bandplans:import`, on the phone too.
    Spectrum lanes, Tuner (band row under the frequency, mode and step follow the band, PMR446 ch 1–16,
    "routiers" finds CB 19), ⌘K (Band plans, Import, Edit band, the same scan presets) and Scan a band
    (presets, lanes with group swatches, skips with reasons, "Band plan: France + CEPT · Edit band
    plan") all derive from one shared mock (`wk-bandplan v1`, copied verbatim per board). Mock sweep
    renamed "Land mobile + Marine", 146–174 MHz, 19 hops, 8 s. Mocks stay in Brittany with French
    labels (CB 27, LPD433, Wize 169.4, e*Message 466, DAB+ hidden, INPT (Tetrapol) skipped as
    encrypted).
  - *Performance:* lanes are plain DOM cached per view and width, nothing per frame, no new blurred
    surface; long lists (imports, channels) are capped behind "Show all".

- **Scanner: one-hop watch and follow hits (owner tried PMR446, 2026-10-12; canvas v85).** A PMR446
  scan looked stuck: the Tuner stayed at 446.100. That is right (200 kHz fits in one hop, so the
  receiver parks at the centre and watches all 16 channels through the FFT; spacing is the raster
  that names hits, not a tuning step), but the UI did not say so. Owner: "the UI needs to be more
  explicit".
  - *One hop reads as watching:* "Watch PMR446 · takes the receiver", "All 16 channels at once · parks
    at 446.100"; the Tuner row "Watching PMR446 · 16 channels 446.000–446.200" with Pause / Stop and no
    progress bar; Scanner header "Watching PMR446 · 1 found". Multi-hop plans say "Steps through 19
    hops of ≈1.5 MHz · full pass ≈ 8 s" and "Start sweep". Channel count from the plan's named
    channels, else the raster.
  - *Where it looks:* the Spectrum shades the watched band (one hop) or the current hop's window
    (sweep), amber when paused, with channel ticks and a chip naming the hit ("PMR446 ch 3"), filled
    when heard, outlined when only logged.
  - *Follow hits (orchestrator's recommendation, owner to confirm):* on a voice band a hit moves the
    demodulator to the channel, the hardware stays put, and it plays until quiet plus a 2 s hang;
    Tuner digits show the channel, the row reads "Hearing PMR446 ch 3" with Skip / Ignore / ☆ / Stop,
    Listen and the tuned card say "Heard by the scan". Option in the planner: on when the plan tries
    FM or AM, off for data bands; "Stop on activity" is hidden for one-hop plans.
  - *Fixed on the way:* "This scan" only lists hits inside the scan's ranges; scan duration uses the
    shell's start time; the one-hop running ruler lost its glow and "covered" fill.

- **Design system v1 approved (owner, 2026-10-16).** The
  [spec](../superpowers/specs/2026-10-12-design-system-v1-design.md) and its
  [plan](../superpowers/plans/2026-10-16-design-system-v1.md). One UI kit, canonical in
  `packages/brand/tokens/ui.css`: the v2.1 token block moved in byte for byte (no new colours),
  then the scales (type: ten sizes, weights 400 and 700 only; space; control heights; radius;
  motion; elevation `--wk-e1` to `--wk-e4`), the base rules (focus, selection, reduced motion)
  and one recipe per component, in three cascade layers (`wk-tokens`, `wk-base`, `wk-recipes`).
  `tokens/ui.json` is generated from it; the brand validator checks contrast per scope, the 30 KB
  budget and colour literals outside the token layer, and pins the token block by hash. On the
  canvas, a "Design system" row holds the Kit board (styles only) and the Components board (every
  recipe in three scopes beside the variants it replaced, and the inventory).
  *Why:* the owner asked to "optimise everything": one recipe per component instead of copies
  per board, and one file the canvas, the Pi pages and the web app all load, so they cannot drift.
- **Boards migrated onto the kit (2026-10-16; canvas v98–v100).** Every board imports Kit as the
  first child of its root and lost its token block, `@font-face` rules, copied rules and the
  local switch, segment and colour-string helpers; state is passed with `aria-*` and `data-*`
  attributes. Only the approved snaps of spec §4–§5 change what you see (sizes, heights, radii,
  letter-spacing, quiet selected states); before and after shots of every board, dark and Paper,
  checked it. Batches in their own harness copies: (a) Scanner, ScanPlanner, Identify;
  (e) Spectrum, Map; (b) Settings, SettingsPhone, Palette; (c) Activity, Recordings, Messages,
  Decode, Json; (d) Tuner, Receiver, Listen, Tuned, TunedGallery; then Immersive alone. The
  `--wk-shadow*` aliases are removed: elevation is `--wk-e1` to `--wk-e4` only, with the same
  values. [THEME-TOKENS.md](THEME-TOKENS.md) is now the rationale and history and points to
  `ui.css` for values; [`ui-kit.md`](../../packages/brand/docs/ui-kit.md) is the recipe reference,
  with the boards that use each recipe.
- **Drawers are solid (owner, decided 2026-10-12 with the spec; applied 2026-10-16).** Activity,
  Recordings, Scanner, Settings and the Map drawer use `.wk-drawer`: `--wk-glass-strong`, no
  blur, `--wk-e3`. Menus, toasts and tooltips are solid too. Blur is left only on the glass
  islands (one radius, 24 px, dark grounds only), never inside another blurred element, and never
  on Paper. *Why:* a full-height blurred drawer over the waterfall re-blurs a large region every
  frame.
- **Order of the sub-projects: A → C → B (owner, 2026-10-16).** A, the design system, is done;
  next is C, the web app foundation; B, the Pi pages (`packages/sdr-host/ui`) on the kit, comes
  after it. This replaces the order A → B → C recorded on 2026-10-12 (spec §10).
- **Immersive is the interface the web app implements (owner, 2026-10-16).** Sub-project C builds
  C · Immersive, the chosen shell, with the boards it embeds; their states and interactions are
  the acceptance criteria (see "Handoff to the dev team").
- **Notices: receipts and conditions in one top-centre region (2026-11-16; the placement is
  superseded by "Layout: rails and stage", 2026-11-17).** The app toast moved
  from bottom centre to a notice region at the top centre of the free plot area
  (`--wk-free-cx`), 8 px under the top island row and under anything already at the top centre
  (the connection chip when it drops under the top row, and any overlay marked
  `data-wk-top-centre`); below 1100 px it takes the top row from the shell layout. One service
  (`web/src/shell/notices/`) holds two classes. A *receipt* says what a user action did (Saved,
  Copied, with Undo): 6 s, a newer receipt replaces it. A *condition* is keyed state
  (`link:<source>`, `pwa-update`, `voice-start`, `rate-policy-skip:<source>`): its toast shows
  8 s and folds into its status place (the Receiver chip's amber triangle and "Samples lost",
  the Receiver panel's full line, both grey while the facts are stale). The region shows at most
  one condition toast and one receipt; neither removes the other. A condition toast is never
  displaced: another condition waits, in order, and shows when it goes if still active (the same
  key takes the new text in place). The update toast stays until Reload or ✕. Timers pause while ⌘K is open and while a toast is hovered
  or holds focus; a toast never takes focus; ✕ is a labelled button; warnings carry a triangle
  and words, not colour alone; the rise is 150 ms (`--wk-dur-2`), none under reduced motion.
  While the region shows something the tuned card keeps off its top-centre anchor, and no
  floating link toast shows while the Receiver panel (which lists it) is open. The scan plan's
  in-drawer toasts are receipts in the same region now. *Why:* a link warning repeated on every
  cause flip and buried the Undo of the last action at the bottom, next to Listen and the dock;
  a condition is state, so it belongs in a status place, with one announcement per episode
  (rules in [WEB-APP.md](../WEB-APP.md#notices)).
- **Notices beside expanded Activity: the widest empty room (2026-11-17; superseded by "Layout:
  rails and stage").** Expanded Activity
  (Cards, Expand) spans the window between the island rows, so there is no free plot for the
  notice region; centred on the normal drawer's free area it landed on the cards. Measured at
  1440×900 the drawer starts at y 88 with its header controls at the ends (title and Live at the
  left, Columns and ✕ at the right), and the Receiver stays where a full-height drawer leaves it
  (688..988), so the top row has 200 px between the Tuner and the Receiver and 420 px right of it.
  Rule (`regionPlacement`, `web/src/shell/notices/top-centre.ts`): the widest top-row gap, a
  16 px gutter from each island and the window edge, when it is at least 360 px wide, top aligned
  with the row (then under the connection chip if it sits there); else the widest empty stretch
  of the drawer header, a gutter clear of each control, centred on its height; else the normal
  place. *Why:* both keep every card and drawer control clear; the top row is free room outside
  the drawer, the header middle is the fallback for windows below 1188 px where the drawer is not
  full height. Below 1100 px Expand changes nothing and no room exists (open gap, closed by the
  next entry: on a phone with any drawer open the region still overlaps the drawer header).
- **Notices in a covering drawer: a slot under its header (2026-11-17; the rule is superseded by
  "Layout: rails and stage": `regionPlacement` is gone, and `computeLayout` docks the status items
  in the drawer's notice slot when the strip would land on a covering drawer; the slot mechanism
  below is unchanged).** At 390×844 every drawer
  spans the window between the island rows (header at y 152..211), so the region at 16,144 sat
  on the title, Live and ✕. Two places were weighed: (a) a banner docked inside the drawer under
  its header, in the drawer's flow, pushing the body down; (b) a slot above the bottom row. (b)
  was rejected: on a phone the bottom row is Listen and the player, the reach zone the region
  left on 2026-11-16 because it buried Undo beside Listen, and reserving it would shrink every
  drawer's list for a notice that is usually absent. (a) won: it is where the eye already is in
  a drawer, the layout reserves the room only while a notice shows, so nothing can be covered,
  and it needs no measuring of controls. Rule (`regionPlacement`): when the normal place would
  land on the open drawer and that drawer has a notice slot, the region docks there
  (`data-where="drawer-slot"`); the expanded-Activity rules above still come first. One generic
  mechanism: the kit `Drawer` (and Settings' own header) renders an empty
  `.wk-drawer-notices` slot right after its header, registered in `web/src/ui/notice-slot.ts`;
  the shell's region portals its toasts into it, as a full-width flat banner on the drawer's
  surface (no shadow, text start-aligned). Empty, the slot is `display: none`. The push is not
  animated (only the toast's 150 ms rise, none under reduced motion), so no layout transition can
  loop with the region's measuring; condition and receipt stack in it, ✕ and Undo stay
  reachable, `role="status"` and no focus moves. Wide windows are unchanged: beside a
  full-height drawer the region already keeps to the free plot. *Why:* a notice must never cover
  a control, at any width; a reserved place in the drawer's own column makes that true by layout,
  not by measuring. Gated by `ui-check --flow=notices` at 390×844 for each drawer.
- **Notices beside expanded Activity: room as tall as the stack (2026-11-17; superseded by
  "Layout: rails and stage").** The top-row and
  header placements above checked width only, so a condition with a receipt under it (44 + 8 +
  44 = 96 px) ran from the top row (y 16) onto the drawer's header (y 88) and, in the header, onto
  the cards. Rule (`regionPlacement`): the top-row gap is taken only when the whole measured
  stack ends 8 px above the drawer (under the connection chip too), the header only when the
  stack is no taller than the header; else the expanded drawer's notice slot, which every kit
  drawer has, so the stack pushes the cards down instead. The height used is the tallest the
  region measured for what it shows now (it wraps taller in a narrow gap than in the slot), so it
  cannot swing between places. A move remounts the toasts (a portal into the slot is a new
  parent): a toast button that had the keyboard focus gets it back on its new element (same toast,
  same control), and the moved toasts are announced again by their `role="status"`. *Why:* a
  second announcement of a toast the user is already reading is a smaller cost than suppressing
  live-region content, and moves happen only when the stack's height or the drawer changes.
  Gated by `ui-check --flow=notices`: the stacked region at 1440×900 expanded and at 390×844
  (expanded Activity, Recordings), ✕ and Undo inside the window, focus kept.
- **No Messages view (owner, 2026-11-16).** Decoded messages fold into Activity › Cards, with
  Expand to widen the drawer over the plot; the dock loses its Messages button, and old Messages
  links and the palette alias open Activity › Cards. The canvas still draws Messages in the dock
  until it is next redrawn. *Why:* one place for linked activity data, not a second board that
  shows the same decodes.
- **Hints: a quiet mark, one sentence, a learn card (2026-11-17).** Permanent help text under
  every control made panels dense and made nothing primary. A labelled control that needs
  explaining now carries a small info mark (Tabler `info-circle`, 14 px in a 20 px round button,
  `--wk-text-4`, 4 px after the label, never at the row's far end); everything else about the
  control lives behind it. Two depths, one element: the **hint** (one sentence, up to 280 px) and,
  for the few deep concepts whose options each need a line, the **learn card** (the same bubble
  pinned: the sentence as lead, up to four term rows, one foot line, up to 340 px). Icon-only
  buttons keep their name tips (`.wk-tip`); hints never replace them.
  - *What earns a hint:* a term of art (Squelch, De-emphasis), a cost the listener would blame on
    a fault (a delay, a restart, a change every device hears), options that cannot be told apart
    by name (Off / Slow / Fast), or a figure whose meaning depends on how it is counted. Not a
    control whose label and visible state already say what it does, and not a hint that restates
    the label (the removal test: delete it; if nothing is lost, delete the mark). Order of fixes:
    a better label, grouping, visible state, then a hint, then a learn card, then the docs.
  - *Never in a hint:* live state or values (the label line says what is true now), warnings and
    errors (notes and notices), anything needed to finish a task, a safety consequence at the
    moment of acting. Budget: one mark per row; none in island heads, the dock, toasts, status
    items or on the plot; at most one learn card per section.
  - *Behaviour:* the pointer opens it after 400 ms and it closes 120 ms after the pointer leaves
    both the anchor and the bubble (the bubble can be hovered and its text selected); keyboard
    focus opens it at once, and it then stays while the mark has focus, whatever the mouse does,
    until blur or Escape; a click, Enter, Space or a tap pins it (the learn card when there is
    one), and the same again, Escape or a click elsewhere closes it. Escape closes the hint only:
    the panel under it stays open and focus stays on the mark. One hint is open at a time; for
    500 ms after one closes the next opens without the delay. It closes when its host scrolls,
    closes or the window resizes, and it never opens by itself.
  - *Accessibility:* the mark is a real button (`About <label>`, `aria-expanded` and
    `aria-controls` while its bubble is drawn: a hint with no room anywhere is not expanded and
    controls nothing); the explained control and the mark point `aria-describedby` at
    an always-mounted `hidden` copy of the sentence (out of the reading flow), so a screen reader
    hears it on the control without finding the mark; a pinned learn card adds its rows and foot
    to the mark's description. No `title` attributes for explanations. The open hint is
    `role="tooltip"`, the learn card a named `role="group"` that takes no focus, except a bubble
    cut to its room (below), which scrolls: Tab from the mark goes into it, the arrows scroll it,
    Shift+Tab goes back to the mark, and Escape there closes it with focus on the mark. Focus in a
    cut bubble never drops to the page: when it becomes whole (the hint stays open), is not shown,
    or a scroll, resize or click on nothing focusable closes it, focus goes back to the mark first
    and stays there through the whole click (the mousedown that follows, on touch after the finger
    lifts, would drop it to the page); a click on something focusable keeps the focus it gives. On a coarse pointer the mark has a
    44 px hit area.
  - *Placement:* inside the surface that holds the mark (island panel, drawer, sheet), 12 px in
    from its edges and clipped to the window; above the row it explains, else below; when neither
    side has room for all of it, the roomier side with the bubble cut to that room and its body
    scrolling. Never over its own row (the label line and its control). A cut is never shorter
    than the bubble's own padding and border plus two lines of text (read from its computed style;
    a shorter box would still draw its padding and border over the row or out of the host). With
    less room than that on both sides, as when the row fills its host, the bubble goes out of the
    host into the window (12 px in from its edges): above the host, else below, right, left, clear
    by the gap of the host, its row and every other island, whole on the first side it fits, else
    cut to the tallest free room around the host if that holds the same two-line minimum. Only
    when nothing does is no bubble drawn; the mark is then not expanded, and the sentence still
    reaches a screen reader through the control's `aria-describedby`. An island a
    layout lays over the host's edge is cut out of that room. So a hint cannot touch another
    island or plot data and needs no slot in the layout. Solid, unblurred, `--wk-e2`; opens with
    a 120 ms fade and 4 px slide, and simply appears under reduced motion.
  - *Writing rules:* the voice of someone who knows radio sitting next to you: plain, calm,
    present tense, active verbs; no "please", "simply", "just", "allows you to", exclamation marks
    or marketing. One sentence of at most 15 words saying what the control does for the listener,
    starting with the verb; a second of at most 8 words only for a cost or a choice; sentence
    case, ending with a full stop. Never restate the label; a term of art only as the label being
    explained or with its plain meaning beside it; units only when they help choose, rounded
    ("about 1 s"); never dBFS, samples, sample rates, route names, buffers or filter types; no
    gestures the control already affords ("drag", "click"); no state ("currently") and no
    cross-references. Use the app's own names. Learn rows: the term, then at most 14 words; a
    shortcut is a key cap, last. Before a hint ships, the flip test (someone who never used a
    radio can say what changes when the control is flipped) and the removal test.
  - *Code:* `web/src/ui/Hint.tsx` (`useHint`, `HintMark`, `hintRow`), the placement in
    `hint-place.ts` and the one-at-a-time controller in `hint-controller.ts`. The recipe is
    web-local (`web/src/ui/hint.css`, marked `wk-explore: hint`) until it is approved into
    `ui.css`. Listen's strings live in `web/src/features/listen/hints.ts`, with the rules as a test.
    Gated by `ui-check --flow=hints`: at 1440×900 and 390×844 every mark is reached by Tab, its hint
    lies inside its host and the window and meets no other island and never its own row, a cut
    card (the flow makes a learn card longer than the window, so one is met at both sizes)
    scrolls by keyboard (End to its end) and gives focus back to the mark when it closes or
    becomes whole, including after a real click on plain text, a real click on another mark keeps
    focus there, a hint with no room anywhere is not drawn and not expanded, Enter pins, Escape
    closes the hint only, a tap pins.
- **Listen panel: essentials first (2026-11-17).** The Audio options panel stacked five sections,
  each with permanent prose, a 44 px hatched level block and two sets of figures. Now: Volume as
  one row; Squelch (mode, a slim 8 px level bar with the squelch as an amber handle, hollow in
  Auto and solid in Manual, absent in Open, one caption "Opens above −46 dB · Signal −40 dB",
  Voice only, Tone squelch when a tone is heard or set); Source; Sound folded into one row that
  says what is behind it ("Level, de-emphasis, filters") or, when something there is not at its
  default, what is set; then a footer with **Record**, the delay ("180 ms delay") and All audio
  settings. Each field reads name and mark on the left, what is true now on the right (the squelch
  state **Voice heard**, **Tone heard**, **Playing**, **Waiting for voice**, **Quiet**, **Open**;
  Source **Playing NFM**). Notes exist only while their problem holds (no decoder, an encrypted
  call, audio breaking up, several devices listening). Figures read dB, not dBFS. The stream line
  (rate, client count, health) and the core-filled and rebase sentences of the audio-health detail
  left the panel; they stay in the API. Three marks at rest (Squelch and Source with learn cards,
  Voice only), two more in Sound. The fold is remembered per browser and never opens by itself.
  *Why:* most sessions touch volume and squelch and nothing else; this puts them first and keeps
  the answer to "why is it quiet?" in one block, and the fold absorbs later sound controls.
- **Layout: rails and stage (owner, 2026-11-17).** Every floating element used to place itself
  (CSS centred on `--wk-free-cx`, the notice region measuring the DOM every 500 ms, the connection
  chip reading a store the shell wrote, the plot inset in a CSS `:has()`), so a right drawer moved
  the Receiver, the dock, the player and the notices, and nothing checked the result: the player
  landed on the card line and notices sat on the first row of signal chips. Now one pure function,
  `computeLayout` (`web/src/shell/layout/compute.ts`), takes the window, the drawer state and each
  element's intrinsic size and returns every rectangle; components only report sizes, and each
  slot carries `data-wk-slot` and `data-wk-rect`. The model:
  - Two *rails* hold the chrome and never read the drawer. Top rail: the Tuner at 16,16, the
    Receiver at the right corner (under the Tuner, 8 px down, when the row cannot hold both), and
    the *status slot* between them (y 16..72). Bottom rail: Listen at the left corner, the dock
    centred on the window and never within a gutter of Listen's *open* width (compact below
    1180 px; hidden below 761 px or when Listen's closed head and the compact dock cannot share the
    row, where the search button takes over). Listen widens to 420 px while Audio options are open
    and the dock reserves that width (less on a narrow window: `W − 48 − dock width`, so 340 at
    836 px and 420 from 916 px), so nothing moves when Listen opens and the open head never
    covers the dock: the dock stands at 452 from 916 px up to 1395 px (off centre by 58 px at
    1280 px, 126 at 1100), centred from there. On a phone the open head keeps 8 px from the
    search button (302 px at 390).
  - A *stack* above Listen: the player storey (x 16, up to 560 wide, 16 px above the bottom rail's
    top, the taller of Listen and the dock, so it clears both), then the
    tuned card's home ("above Listen", 16 px over the stack). The card home moves by the player's
    height and a gutter when a recording starts or stops; that is the one stated move. With no
    room for the expanded card on its anchor it shows its minimised line there, instead of
    jumping to another anchor; it still hides at 1100 px and below and under covering surfaces.
  - The *stage* between the rails takes the drawers. From 1100 px a drawer is a column under the
    Receiver (top 88 on the default rail). **One footprint for every drawer (owner, 2026-12-30):**
    it takes the whole width from a gutter right of the dock to the window's margin and runs down to
    the window's edge, whatever it holds, over the spectrum or the map, with its pane open or not.
    Where the dock leaves less than 360 px there (windows under about 1290 px) it is 420 px wide and
    stands on the bottom rail. The per-drawer widths and the resize grip are gone: *why:* four drawers
    with their own widths and feet read as four designs, and a pane that moved its drawer felt broken.
    The dock keeps one width for that: the active view's button is as wide for Map as for Spectrum.
    The pane fills everything left of the column, joined to it: where the two share a top or a foot
    the column's corner is square, and where the column runs on past the pane the inner corner is a
    16 px curve. Expanded Activity, an attached pane, any drawer below 1100 px and the phone
    sheet are covering surfaces: from 16 px under the top rail to 16 px above the stack (182 px
    off the bottom with the player, 96 without). The pane attaches left of the column when it has
    the player storey's width (560 px), else a push-in pane becomes a screen in the drawer.
  - The *status slot* holds the notices, the connection chip and the "Receiver paused" label, in
    two groups that never push each other: the state group packed against the Receiver
    (condition, connection, then paused), the receipt against the Tuner. When the row is too
    narrow: the condition goes compact (168 px, one line), the connection chip title only, the
    condition an icon, the receipt wraps to two lines; then every item moves to the strip under the
    top rail (below) when the strip shows more of them than the slot can, and only then does the
    lowest-ranked item wait. A lone item wraps to two lines before it changes form. A waiting item's
    timer waits with it (a toast's 6 s or 8 s run only while it is on screen, so a receipt with Undo
    is never lost unseen); it shows, with its whole time, when there is room. Below a 200 px slot or with the Receiver
    stacked (phones) the items stack in a strip 8 px under the top rail, at the strip's width;
    with a covering drawer open they dock in its notice slot (the 2026-11-17 slot entry stands).
    Beside a drawer column (a narrow slot on a wide window) the strip stops 16 px left of the
    column, and with the column's pane attached the items dock in the column's notice slot.
    An item taller than the 56 px row is clamped to it. Every status item renders inside the shell
    (the connection chip and the paused label in the shell's guest layer, beside the notices),
    under the open island panel and the ⌘K palette, and hides while the palette is open.
  - The *plot* gets its inset (top rail + 12: 84, 132 with the scan hold row, 148 on a phone), a
    cap so the scale rows end 16 px above the stack, and every chrome rectangle over its body as
    *exclusions*: `placeLabels` treats them as taken, so signal chips flow around the card, the
    strip and the drawer. Its status notes ("No source connected", "Use Auto range") stand on the
    note row (40 % down, centred on the plot left of a drawer column), else at the nearest free
    spot along that row and the rows around it, 8 px clear of every exclusion; with no free spot
    (a sheet over the plot) a note is a status item in the status slot, never under chrome.
  - *Open island panels* are part of the layout. A panel going down starts 8 px under the whole
    top rail (under the Tuner's hold row too, when that is the taller island) and keeps 8 px above
    the bottom rail; Listen's going up starts 8 px under the top rail (on a
    phone: under the stacked Receiver, 390×844 caps it at 612 px), and it scrolls past that. On a
    stacked top rail the Receiver yields (out of sight) while the Tuner's panel is open over it.
    No frame island ever covers an open panel. The tuned card and the player yield the same way:
    while an open panel stands over them or within 8 px of them (Listen's over the card's home
    above Listen and over the player storey, a tall Tuner panel over a card on the left), they are
    out of sight in place, still mounted, measured and playing, and the shell lists them as
    waiting; they are back on the same rectangles when the panel closes. A status item within
    8 px of the open panel's room yields too (on a phone the Tuner or Receiver panel over the
    strip): out of sight in place and inert, its timer paused; it comes back with the time it had
    left when the panel closes, so a receipt's Undo is never lost under a panel. Known limit: a toast
    that comes back under a pointer that does not move runs its clock until the pointer moves. A docked item
    yields with its drawer when the panel covers that. The notice region and every status guest
    (the connection chip, back to live, the paused label, plot notes) decide their render, inert
    state, focus and timer from one layout predicate (`statusState`), carried on the element as
    `data-wk-state`. Focus inside an item the reader cannot see moves to the open panel's
    trigger, so it never falls to the page. A panel opened this
    frame and not measured yet counts as all the room it may take (its island's column, as tall
    as its cap), so the card is never drawn over it, not even for the first frames. Nothing moves
    for a popover, and no island lies over an open panel, so a hint inside it never meets one. A
    hint's room ignores an island out of sight.
  - *Motion.* Frame elements never ease. When a layout change moves the tuned card (the player
    starting, a drawer opening over a right anchor), the card glides (260 ms) to its new home and
    sweeps the box of its two homes: a slot entering that box (the player, a drawer, a pane, a
    status item, the map's side panel) is held out of sight until the card lands, and the plot's
    exclusions cover the whole box meanwhile. "Lands" is measured, not timed: the hold lasts at
    least the glide and its 60 ms margin, then until the card's painted box stands at its new
    home (a slow page starts the glide late, on its first frame), 4 s at most. A move the layout forces eases out with no
    overshoot, so the card never leaves that box; a move the reader asks for keeps the spring.
    With reduced motion there is no glide and nothing is held.
  - *Dragging the card.* The dragged card's live rectangle is the card's rectangle for the plot's
    exclusions and `data-wk-rect`. It stays 16 px inside the window and left of a drawer column,
    and a gutter clear of every island (the rails, the status slot or strip, the player, the dock
    or search button, the drawer, the map's chrome, the open Listen head at its open width and an
    open panel's room): a pointer over an island holds the card at the
    nearest legal spot one or two push-outs away (out of one island along one axis, then out of the
    next), else where it last was. The layout clamps it, so when something opens under a still
    pointer (Listen, a panel) the held card jumps clear. The drop snaps to the nearest free anchor as before.
  - *Insufficient height* (a short or zoomed window) collapses in this order, each step only when
    the one before leaves too little; nothing overlaps at any step:

    | Step | When the scale rows' room above the stack is | What gives |
    | --- | --- | --- |
    | 1 | under 148 px (100 px of rows + the 48 px trace floor) with the full player | the player shows its compact line (play/pause, title over the progress, time, close) |
    | 2 | under 148 px with the compact line | the trace floor yields: the trace shrinks toward 0 |
    | 3 | under 100 px | the discovery row and the band ruler hide (54 px of rows left: axis and lanes) |
    | 4 | under 54 px with the player | the player waits out of sight, still playing |
    | 5 | under 54 px over Listen | every scale row hides; the waterfall alone |

  - *The map's chrome* is laid out with the rest, by the same rails and stage. The corner (the
    Live chip at the window's right gutter, the scale left of it, the attribution line above them)
    stands on the bottom rail right of the dock when the rail has room for the chip and the scale,
    else above the stack; a drawer column over it stands a gutter above the attribution line. The
    layer rail stands under the Receiver (under the strip when one shows), its side panel (the
    selection, the overlays menu) 10 px left of it and the station chip centred left of both, all
    clamped above the corner and the stack. A drawer opening moves one part of it: the corner steps
    left of a drawer column, a gutter above the stack, so the attribution stays readable and the
    column is the same over either view (1280×800 with Activity open: the Live chip at 764,660). The
    stage chrome within a gutter of a drawer, pane or sheet waits out of sight. The
    tuned card's anchors and the map's own label placement keep off all of it. The pointer's
    hover tip and the cluster chooser are popovers at the pointer, like island panels.

  Expected numbers: 1440×900 Receiver 1124,16; dock 474,820 492×64 (1280×800 452,720; 1100×800
  452,720 448×64); player 16,734 560×70; card
  16,278 (expanded 440) or 16,666 (line); every drawer column 982,88 442×796; expanded Cards 16,88
  1408×630. 390×844: Receiver 16,80; player 16,678 358×70; sheet 16,152 358×510. Deviations from
  the design sketch: a two-line status item is 52 px tall in the strip too (the sketch said 54);
  playback never resizes a drawer (its column keeps clear of the player storey whether or not a
  recording plays); the pane starts under the top rail like the other covering
  surfaces (under the Tuner's hold row too). Frame elements carry no position transition. What
  does move, exactly: the card's home by the player's height and a gutter (stated above), a card on
  a centre or right anchor stepping left of a drawer column, the map's stage chrome under the strip
  when status items stack there, and the collapse steps of a short window. *Why:*
  "what moves when I open a drawer?" is now "nothing": the dock that opened it stays under the
  pointer, and a notice never covers data on a wide window. Cost accepted: drawers are 72 px
  shorter at the top, and 80 px more where they stand on the rail. Gated by unit tests of the
  expected rectangles, fast-check properties down to 320×400 (no two islands intersect, all inside
  the window, frame and map chrome identical with and without a drawer, no chip under chrome, no
  shown slot inside a glide's box, a dragged card a gutter clear of every island, no frame island
  over an open panel, no card or player shown over one) and `ui-check --flow=layout` (settled
  cells that require every expected island on screen or listed as waiting, motion samples with
  the transitions on, the Map view at every viewport, and Listen's panel open on the phone and at
  1440×900).
- **The Transmission view (2026-11-23).** One view per transmission, pushed into the drawer the
  user is in (Recordings' **Details**, a transmission's Activity row); from a place with no drawer
  (the tuned card's earlier rows, the player's title) it opens in Activity. Sections, in the order a
  listener asks: Listen; What we know (Who, Tone, Signal, Ended, Kept, one short value each in
  words); Conversation (oldest first, **Play all**; a time heuristic is titled as one); On this
  channel (History of …, Open in Scanner, Tune: the only doors that leave); Details, collapsed and
  remembered, with every id and raw number. The Tone row always shows for analog FM, in three honest
  states: the value, `No tone heard` only for the recorder's stored absence (an empty live reading
  is `Not measured`), else `Not measured` with why.
  Codes become sentences from one table (`web/src/features/transmission/words.ts`). Back and Esc
  return to the exact origin in one step (the host keeps its list state: Recordings remounts its
  list on its saved scroll, Activity keeps its list mounted under the view); opening never writes
  another panel's search, so **History of …** is the channel's list only and ⋯ **Evidence** became
  **Open in Scanner**, with a notice when the discovery cannot be fetched. The view renders one DTO
  from `loadTransmission(ref)`, which composes the recording, Activity, discovery and observation
  calls behind one adapter; the core serves the same DTO at `GET /api/transmissions/:ref`, and the
  view reads only its `copy` links from it so far. *Why:* the user's question about one over ("which tone was it?") had
  no place to be answered, and every door led to a place instead of the thing.
- **The Transmission view, simple first (2026-12-30).** Replaces the sections of 2026-11-23, one page
  for an analog transmission and a digital call: what and when, small, over the frequency or the saved
  name, large; the player; three equal actions (Keep, Download, Tune); the facts as tiles (Tone always
  for analog FM, Signal with bars when measured, Talkgroup and Radio for a call); the Conversation;
  This channel, two rows that say what they open (**Everything heard here**, **What the scanner
  found**) instead of History and Open in Scanner; **Technical details**, collapsed, holds every other
  fact (ended, why kept, ids, JSON). *Why:* the owner found the page crowded and two of its three
  doors unclear; tone, strength and download are what a listener comes for.
- **Recordings by frequency (2027-01-01).** Recordings is the third user of "drawer + attached pane":
  **Frequencies** in its header opens one line per channel (frequency, name, what was recorded, last heard,
  number) beside the list, which neither moves nor changes width. The pane is a way to filter, not a second
  list: a chosen line is a `Channel` chip of the drawer's own search, next to the other chips, the text and
  Kept, and the lines answer to that same search without the chosen channel. **All frequencies**, pinned
  first with the total, is the way back; the chip's × does the same where the pane is not shown.
  - *Lines, not tiles:* both were drawn with about 500 channels and 4,000 recordings. Tiles fit a few more
    channels on the screen (about 19 against 15 at 1440 by 900), but they break the column of frequencies
    the eye runs down, make latest-first a zigzag, and their text stands at another height when a channel
    has no name. Lines keep every frequency, time and number in its column without rules or column heads.
  - *Analog, digital and data* are the same small words in one place, most first; no colour, no icon.
  - *Recordings that tell no frequency* are one line of their own, **Unknown frequency**, ordered like the
    others by latest or number and last by frequency.
  - *Nothing moves under the pointer:* while the pointer or the keyboard is in the lines, or they are
    scrolled, each keeps its place and only its figures change; leaving them lets the new order in.
  - *Narrow windows and phones:* the lines are a screen of the drawer with **‹ Recordings**, on two lines
    each; choosing one goes back to the filtered list. On a phone the Recordings header gives its figures
    up for the button, and **All frequencies** shows the total; under 390 px the button is its icon.
    Open or not is not remembered: it is a way in, not a layout.
  - *One header for list panes* (`web/src/ui/PaneHead.tsx`), shared with Activity's columns. A later
    grouping of recordings would take the same pane and the same chip, not another surface.
- **One player model (2026-11-23).** The dock is the one transport and never shrinks under an open
  row: an expanded Recordings row, an open Activity event and the Transmission view only drive it
  (their disc toggles it, their waveform seeks it; no surface holds row state in the player any
  more). The compact line stays, but only as step 1 of *Insufficient height*, and it keeps the
  title (the door to the playing transmission) and **Close**: play/pause, title over the progress,
  time, close. Of the two ways out (rows drive the app player, or the pill keeps title and close)
  both are taken because they answer different causes: the row-driven shrink was the bare pill the
  user met (a row's waveform and Play beside a dock that had lost its title, Next and Close, so two
  players seemed to run), while the height step is this document's own rule for a short window,
  where a full transport would overlap the plot. The transition table (idle, loading, playing,
  paused, ended, error × play row, play all, next/prev, close, end, error) heads the player model
  (`web/src/features/playback/service.ts`) and is tested cell by cell. *Why:* one thing that plays
  should look like one thing everywhere, and a control that can play must also say what plays and
  let you stop it.
- **Gain hint (2027-01-01).** When the core advises that the gain may be too high, the hint takes the
  place of the quiet line under the gain slider, same height, so its coming and going moves nothing;
  the gain in the Receiver's head takes the soft amber, with no mark. Closed it is four words; open it
  is one sentence, one action (**Try one step lower**, with both gains beside it) and the figures,
  folded. Its words say *may*: the core sees clipped samples, not what the listener hears. After the
  click the box stays as it is and offers **Go back** where the action was, because lowering the gain
  can also lose a weak signal and only the listener knows. `×` puts it aside for the band, until the
  advice has ended and come back; a retune, which makes the core observe from scratch, is not its end.
  It replaces the scanner's overload line while it holds: one hint at a time. Not an (i) bubble (those
  explain a label and carry no live state), not a notice (nothing needs the user now).
- **Missing scanner history (2027-01-01).** One neutral box at the top of the Scanner, no alarm colour:
  nothing is lost by waiting, and the earlier recordings are protected meanwhile. **Resume cleanup…**
  confirms inside the same box, which keeps its size; Cancel takes the place of the button just
  pressed, so a double click never confirms. The confirmation says what may be deleted, not what the
  system calls it.
- **One page per transmission, by link too (2027-01-01).** A link to a transmission's event opened the
  older event sheet while a click opened the Transmission view. The event detail is now for decoded
  messages only: opened by an id that turns out to be a transmission, it hands over to the view, and
  the address bar keeps that event's link while the view is open. Signal reads Strong, Medium or Weak:
  *Clear* promised a voice one can understand, and the number only measures strength. The channel's
  door says **First heard 12 Nov** instead of *Heard 349522 times*: the count was the scanner's
  checks, not transmissions.
- **Recordings without a clear voice fold (2027-01-01).** The core says which recordings have no
  clear voice, and keeps no more and no fewer for it. Neighbours become one line, `12 without a clear voice`, half a
  row high, only a chevron, no colour, its times in the rows' time column. *Why not a filter or a section:* the
  list stays one list in time order and nothing is hidden without saying so, in place, one click away.
  The words say what was not found, never what the sound is: the core can be wrong. One alone keeps its
  row, only softer. What is selected, linked or playing is always drawn, and while the pointer or
  the focus is in the list a drawn row never folds. They never stack with each other: the number on the
  line, the rows it opens and Next are one list (`web/src/ui/quiet-folds.ts`, shared by both lists).

## Open questions and next topics

- Auto band map: answered by the Scanner decisions (discoveries tag the spectrum).
- Activity follow-ups: unread state and watched talkgroups/capcodes, real time-range
  picker and jump-to-time, bulk actions (export, copy, audio clip). Columns pane: whether a
  column can have its own Live/Pause and audio follow (auto-play new calls in one column only).
- Right-click menus on signals (Listen, Decode as…, Save): built 2026-10-17 in the web app
  (`web/src/plot/SignalMenu.tsx`), its rows run the palette's actions. Identify first, then
  Decode as…, Listen here, Save frequency, Show in Activity, Copy frequency; acting on another
  signal tunes there first. Long press on Android, Shift+F10 or the menu key on the focused plot.
  Drawn 2026-10-17 on the Spectrum board (tweak `signalMenu`),
  from the web app's menu: the frequency and channel on a quiet first line, Identify (`I`),
  Decode as… (a list of the 14 protocols the core can probe, with their decoder, and Back),
  Listen here / Tune here / Listen, Save frequency (suggested group), Show in Activity, Copy
  frequency; read-only keeps the last two. Rows run the palette's actions, tuning there first.
- Tuned card placement: answered 2026-10-11 (drag by the type tile, magnetic snap to
  anchors). Pinning a second card to watch another frequency is not planned.
- Palette follow-ups: should tuning previews retune the hardware (as drawn) or show a
  ghost VFO only? Owner to judge after trying it. Palette on mobile (bottom sheet?).
  Single-key shortcuts and `G` chords need a design pass with the full keymap.
- Recordings follow-ups: where "Capture IQ" starts (palette command and Receiver island
  are the candidates; not drawn), capture length / size limits, and whether a running
  capture shows in the shell like the red recording row. Playlists or folders are out on
  purpose; revisit only if search plus day grouping stops being enough. `S` means *keep*
  in a focused Activity list but *save frequency* in the palette keymap: settle in the
  keymap pass. Recordings at phone width needs a look on a real phone layout.
- Settings follow-ups: ⌘K now lists every setting (answered 2026-10-11; the real app must
  build both from one registry, the canvas keeps a copy in Palette); first-run
  setup (the Pi first-boot page asks for the location today); guest accounts and what
  they may change; profiles or presets ("Night", "Portable"); editing the configuration
  as text. The Listen island still says Auto squelch keeps "6 dB" while the margin is now
  a setting. Signed-in devices needs the auth design.
- Scanner listen-scan (S3, "Scan a list"), right-click signal menu with Identify first,
  the `I` key in the keymap pass.
- Scanner follow-ups (2026-10-12): confirm Follow hits (default on for voice incl. Airband AM?);
  hop size copy: the canvas uses 1.5 MHz hops (19 for 146–174) while [sweep planning](../engineering/scanner-rules.md#sweep) uses up to 80 % of the
  sample rate (≈1.9 MHz at 2.4 MS/s): the real app shows `POST /api/scanner/plan` numbers; should the
  running pane title read "Watching PMR446"? Should the hold row also say "receiver at 446.100"?
- Band plans follow-ups (2026-10-12): approve the `--wk-grp-*` hues; when the country has no pack
  (or there is no location), should France switch off by itself (today the row says "No Germany pack
  yet" and France stays on)? A custom group picker with swatches instead of the native select? Should
  "Wize meters 169" stay a scan preset? Should a band you added (Harbour channels) get its own lane bar
  in Scan a band? In Immersive's default view the tuned card and saved tags hide both lane names: fine,
  or should one name always win? Dropping a plan onto Your edits places it just below (or refuse?).
- Island panels on smaller laptop screens; mobile layout.
- Design-system follow-ups (2026-10-16): the Tailwind/shadcn mapping and an app component per
  recipe (the empty column of the inventory) come with C. Recipes no board uses yet: `.wk-grip`
  (Immersive keeps its accent resize bar), `.wk-spinner`, `.wk-jump` (Settings keeps its own
  jump-to fade). Glass budget: the Immersive dark views measured 10–11 blurred elements during
  the migration against the 6 of spec §8; six were Spectrum's marker chips and zoom. Canvas v101
  makes those solid (`--wk-glass-strong`, no blur), which brings every Immersive view to 5
  (default, drawer, drawer + pane) with nothing nested and nothing on Paper. Pending the owner's
  confirmation (2026-10-16); the alternative was relaxing the count. Open owner calls from the
  migration (kit promotions, disabled primary, Decode title, Messages feed material) are listed
  in the design notes shared in the project.
- Theme follow-ups: the owner liked the themes (2026-10-11); confirm the Paper waterfall ramp (a / b / c on the Spectrum board) and
  delete the other two; more light grounds later (a cool "Mist"?) only if asked; whether the
  Ink tint should also follow the accent on the Pi image UI; the Map legend's "Aircraft"
  swatch uses the accent while aircraft are coloured by altitude; dark `--wk-text-5` hints stay under AA (decorative only). The ⌘K fuzzy
  matcher still lets a few weak rows through below the right hit (e.g. "ppm").

## Core gaps

Kept in [CORE-GAPS.md](CORE-GAPS.md), the file the core team watches.

## Next session

**Status 2026-10-16 (C started):** the web app lives in `web/` (spec
[2026-10-16-web-app-foundation-design.md](../superpowers/specs/2026-10-16-web-app-foundation-design.md)): Vite +
React on `ui.css` (no Tailwind/shadcn), a mock core in `web/mock/`, a WebGL2 spectrum and waterfall
rendered in a worker on an OffscreenCanvas, the Immersive shell, and the first slice (tune, identify,
tuned card, listen with a Web Audio PCM player) running in Chromium against the mock. Next in C:
run it against a real core, the rest of the spectrum interactions (VFO and band-edge drag, squelch
line, tags), Receiver controls, then the drawers (Activity first).

**Next session: sub-project C, the web app foundation** (owner order 2026-10-16: A → C → B).
Design system v1 (A) is done: canvas v100, every board on the kit, Kit and Components in the
"Design system" row, `packages/brand/tokens/ui.css` the one source (decision log, 2026-10-16).
C implements C · Immersive on that kit: a spec and plans for the real web app, covering the
Tailwind/shadcn mapping of the recipes (and the app column of the inventory), the performance
architecture and the mock data server (section 1 below). B, the Pi pages on the kit, follows C.
New designs keep going through the canvas first (explore → promote, "How we work").

**Resumed 2026-10-16** after four days of core-only work on main. The canvas (v85) is unchanged and
matches `docs/web/canvas/`. The design system v1 spec
([2026-10-12-design-system-v1-design.md](../superpowers/specs/2026-10-12-design-system-v1-design.md),
approved in chat, written spec awaiting the owner's review) is now pushed. `origin/main@b3d75c9`
is merged in, and CORE-GAPS.md is re-audited against it: web-gaps batches 1–3, band plans and
scanner follow-ups ticked many items, and a new section lists core features the canvas does not
draw yet (Activity holes and resets, reception provenance, retention, mesh telemetry and
neighbours, coverage). The owner then approved the spec and the design system v1 plan ran the
same day (above). Drawing the new core features is a separate, smaller topic that can run
alongside.

Handoff written 2026-10-12 after the band plans pass (canvas v83, sticky v84) and the scanner
one-hop / follow-hits polish (v85). Next: the design
system v1 and web app foundation. Two standing rules from the owner apply (see "How we work"): the
canvas stays the design source after the build starts, and performance is a constraint at every
stage.

**Check with the owner first (short):** Follow hits and the scanner follow-ups in "Open
questions"; approve the band group hues (`--wk-grp-*`, THEME-TOKENS
§3.6; seen in Settings › Band plans and the spectrum lanes), then the band plans follow-ups in "Open
questions" (France pack when the country has none, group picker, Wize preset, Harbour lane, lane
names hidden under the tuned card).

**Core since the last merge (main@6b4e5dc, merged 2026-10-12):** the regional display registry and
receiver capabilities are mounted read-only (`/api/regional/*`, `/api/receiver-capabilities`);
CORE-GAPS updated, nothing to tick. The receiver capabilities give no gain table in dB, rate presets
or tuning range by design: the web app must plan for an unknown gain table (index steps, or dB only
where a reviewed source exists).

**Band plans on the canvas, for the design-system pass:** the shared mock `wk-bandplan v1` is copied
verbatim into Settings, ScanPlanner, Tuner, Palette and Spectrum (as the token block was until the
kit); the real app reads one plan store. The `--wk-grp-*` lines are now part of the token block (19 lines).

### 1. Design system v1 and web app foundation

*Status 2026-10-16:* the design-system half is done (decision log). The Pi pages bullet below is
sub-project B and comes after C; the performance-architecture bullet is where C starts.

The owner wants the next big pass to "optimise everything": normalise, refactor duplicates,
make it performant and efficient. Guidance agreed in chat (2026-10-11 late):
- **The canvas boards are prototypes, not app code.** They do not ship (canvas component
  format, inline styles, mock state, one class per board), so speeding them up is wasted
  work. What carries over: the tokens (plain CSS custom properties), the focus / selection
  rules, copy, mock data shapes, and every component's states and interactions as acceptance
  criteria. Prototype devices that must not carry over: Activity's module-level shared store (two
  board instances for drawer and pane), the per-board token copies.
- **Normalise the design system on the canvas** (cheap, and what the real app copies): one
  recipe per component (chip, toggle, segmented control, island, drawer, row, field, toast,
  tooltip), one shared helmet instead of rules copied in every board, a component inventory
  board mapping each component to the boards that use it, duplicates removed.
- **Make the tokens global**: move the token block into `packages/brand` as a themed
  `tokens/ui.css` + `tokens/ui.json` beside `brand.css` (grounds, accents, focus, `--wk-brand`),
  covered by `source/validate.py` contrast checks (read `packages/brand/AGENTS.md` first;
  new colours are approved by the owner, 2026-10-11). Then
  [THEME-TOKENS.md](THEME-TOKENS.md) points there.
- **Apply it to the Pi pages**: `packages/sdr-host/ui` (install / first boot and monitor)
  still uses the brand kit v1.0 Ink + phosphor theme (`packages/sdr-host/DESIGN.md`). Move
  them to the global tokens with the new defaults (True black + Mono, brand-coloured logo).
- **Plan the real web app's performance architecture** as a spec plus implementation plans:
  WebGL2 spectrum and waterfall fed by binary WebSocket frames decoded in a worker;
  virtualised Activity and Scanner lists; code-split drawers; the mock data server serving
  the canvas's fake data so the front end can be built before the core gaps land.

**End of each session:** update this file (decision log, next session), CORE-GAPS.md and the
canvas sticky, snapshot every board into `docs/web/canvas/`, commit only your paths and push
`design/web-dashboard`.

**How the canvas work went well (keep doing it).**
- Settle the shared spec first (a token section, a brief in the scratchpad), apply mechanical
  changes to every board with one script, then give teammates distinct files and the shared
  brief. Shared files: one owner; the other teammate keeps small local hunks and the
  orchestrator merges with `git merge-file` against the common base.
- Check core semantics before writing UI copy ([Lifecycle](../engineering/scanner-rules.md#lifecycle) changed the Pause
  wording mid-pass).
- Verify in the git-ignored `.agents/web-canvas-harness/` with a boards copy and port per
  teammate (`PORT=<n> node shot.js …`); always render with ALL current boards. Publish all
  changed boards in one Artifact call (`root` + `files`), then copy them into
  `docs/web/canvas/` and commit.
- Re-audit CORE-GAPS item by item against `origin/main` with a read-only subagent before a
  handoff; it found nine stale items and eight duplicate groups this time.

## Handoff to the dev team (later)

1. Extract the design system: tokens into `packages/brand`, Tailwind/shadcn theme,
   component inventory mapping each canvas component to shadcn or custom (the
   spectrum is a custom GPU component).
2. One spec per area (shell, tuner, receiver, listen, activity, messages) under
   `docs/superpowers/specs/`, each linking its canvas board; board interactions are
   the acceptance criteria.
3. Data contracts plus a mock data server serving the same fake data as the canvas
   (like the Pi UI preview), so the front end can be built alongside core.
4. Implementation plans from the specs, then build.
