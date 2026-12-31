# Development & Debugging Scripts

This directory contains scripts for capturing IQ data, testing demodulation pipelines, and analyzing signals.

## Interactive Tools

### `auto-capture.mjs`

An interactive Node.js wrapper for acquiring IQ samples from the live `rtlmux` source. It runs the underlying python capture script inside the `demod-test` Docker container.

**Usage:**

```bash
node scripts/auto-capture.mjs
```

**Features:**

- Interactive prompts for all configuration
- Automatic container lifecycle management
- writes captures to `./debug_audio` (mapped to `/data/debug_audio` in container)
- Supports thresholds, pre/post buffers, and multiple captures

### `web-canvas-kit.mjs`

Syncs the design canvas Kit board with the UI kit source
(`packages/brand/tokens/ui.css`): it rewrites the board's `/* wk-ui begin */` …
`/* wk-ui end */` section. `--check` only reports drift (exit 1). See
`packages/brand/docs/ui-kit.md`.

```bash
node scripts/web-canvas-kit.mjs docs/web/canvas/Kit.dc.html [--check]
```

### `bench/zoom-workload.ts`

Zoom sustained workload benchmark (measurement only, web-gaps-9 §4). It runs a
separate long FFT over contiguous seeded CU8 for one to eight viewed slices, on
top of a 2048-point detector proxy, fed in real-time paced 50 ms chunks. Each
cell is checked against the viewed-slice-spectrum budgets (incremental core
0.10 per source and 0.20 total, event-loop p99 increase 2 ms, no missed 250 ms
deadlines, bounded RSS). Output: `samples.jsonl`, `summary.json`, `meta.json`
under `--out` (default `output/bench/zoom-<ISO>/`) and a table on stdout.

**Usage:**

```bash
node scripts/bench/build-zoom-workload.mjs   # bundles to output/bench/zoom-workload.mjs
node output/bench/zoom-workload.mjs --smoke
node output/bench/zoom-workload.mjs --fs 2048000 --fft 8192..262144 --rate 5,10 --slices 1,2,4 --duration 60
```

Other flags: `--variant fft,ddc` (shift and decimate before the FFT),
`--no-detector`, `--span-hz`, `--gap`, `--seed`.

### `bench/scanner-quality.ts`

Scanner quality benchmark (measurement only): plays a seeded synthetic scene with ground truth
through the real scanner (detector, frame tracks, channel gate, passive discoveries, IQ capture
requests, replay trial plan) on a virtual clock. It prints a per-signal table, recall and
identification by class and SNR, splits, false discoveries, CPU seconds per IQ second, and one
JSON line. Decoders are faked: see `scripts/bench/scanner-quality/metrics.ts` for the oracle and
[the quality benchmark](../docs/engineering/scanner-rules.md#quality-benchmark) for what is measured. The `small` scene
(1.024 Msps, 12 s) also runs as a vitest test; `full` (2.4 Msps, 45 s) takes about 90 s. Results
are deterministic for a seed. The fake capture port enforces the real port's limits (2 at once,
6 per source per minute, 2 s ring); `--unbounded-captures` grants every request. The
false-discovery scenes `noise-1024k`, `noise-2400k`, `spurs-1024k` and `spurs-2400k` (120 s
each, about 1 to 4 min) hold nothing real and add false discoveries per IQ hour; `gfsk` (60 s)
is one narrowband GFSK burst transmitter. The quiet-band scenes `lo-spur` (the tuner moves
between two centres under a receiver spur; `--lo-lock on|off`), `carriers` and `voice-id` (a 28 s
NFM voice ID) also run in the vitest test. `--seeds N` runs N seeds and prints onset-to-classified
and onset-to-identified latency per signal. `--rule1 on|off` and `--rule2 on|off` switch the two
[weak-signal admission rules](../docs/engineering/scanner-rules.md#admission) for A/B runs.

**Usage:**

```bash
pnpm exec esbuild scripts/bench/scanner-quality.ts --bundle --platform=node --format=esm \
  --packages=external --outfile=output/bench/scanner-quality.mjs
node output/bench/scanner-quality.mjs [--scene NAME] [--seed N] [--seeds N] [--unbounded-captures] [--rule1 on|off] [--rule2 on|off] [--lo-lock on|off]
node output/bench/scanner-quality.mjs --file capture.cu8 --rate 2400000 --centre 433920000 [--seconds 60]
```

`--file` replays a CU8 capture. With no ground truth it prints counts only: tracks, gate passes,
discoveries, labels and planned trials.

`--truth <dir>` is the [truth scorecard](../docs/engineering/scanner-rules.md#truth-scorecard): the
synthetic truth scenes plus the labelled captures of `<dir>` (`*.truth.json`), with the analog
recorder in the loop. It prints the scorecard JSON and one summary line and exits 1 when it is
worse than `scripts/bench/scanner-quality/truth-thresholds.json`. Labels are proposed by
`scanner-truth-label.ts` (offline multimon-ng and dsd-fme on each on-air stretch, plus the live
decodes recorded with the capture); a person confirms the rest by ear.

```bash
node output/bench/scanner-quality.mjs --truth synthetic
node output/bench/scanner-quality.mjs --truth /path/to/labels [--synthetic off] [--separate] \
  [--only a,b] [--unconfirmed] [--thresholds file.json] [--out scorecard.json]
pnpm exec esbuild scripts/bench/scanner-truth-label.ts --bundle --platform=node --format=esm \
  --packages=external --outfile=output/bench/scanner-truth-label.mjs
node output/bench/scanner-truth-label.mjs --captures /path/to/captures --out /path/to/labels \
  [--only <name>] [--multimon <path>] [--dsd-fme <path>] [--no-decoders] [--force]
# the same scorecard against another revision's scanner (a git worktree of it), or:
#   make truth TRUTH=/path/to/labels TREE=/path/to/checkout
node scripts/bench/scanner-quality/build-against.mjs --tree /path/to/checkout --out output/bench/sq-other.mjs
node output/bench/sq-other.mjs --truth /path/to/labels
```

### `demod-test.sh`

A shell script to test the manual demodulation pipeline on recorded IQ files. Useful for replicating the production `csdr` pipeline and verifying decodability with `multimon-ng`.

**Usage:**

```bash
# Inside wavekit-dev or demod-test container:
/scripts/demod-test.sh /data/debug_audio/iq_capture_2026xxxx.u8
```

### `dsd-fme-voice-ab.mjs`

Real-binary regression check for digital voice. It runs in the core image on a
recorded DMR discriminator capture. The decode must be identical with voice
output on (`-o udp`) and off (`-o null`), and the decoded voice must not be
chopped. See `docs/DIGITAL-VOICE.md`.

```bash
docker run --rm --network none --entrypoint node -v "$PWD:/w:ro" \
  wavekit:local-core /w/scripts/dsd-fme-voice-ab.mjs [--chain "..."] [--decoded-wav /out/x.wav]
```

### `rf-window/`

Measurements for a supervised session on a live receiver (WG7): squelch noise tail per
squelch mode, tone squelch gate, CTCSS/DCS detection and REST retune latency. Each script
needs `--host` (API host, port 9000 by default) and prints its plan without sending
anything unless given `--run` (read-only: GET requests, `/ws`, the audio stream) or
`--apply` (also writes, and puts back the previous live audio config or tuner frequency at
the end or on Ctrl-C). Output is one JSON object per line. Pure helpers are in `lib.mjs`
(tested in `tests/unit/scripts/rf-window.test.ts`).

```bash
node scripts/rf-window/squelch-tail.mjs --host HOST --apply --modes manual,auto,noise --seconds 120
node scripts/rf-window/tone-squelch.mjs --host HOST --apply --tone ctcss:100.0
node scripts/rf-window/dcs-ctcss-capture.mjs --host HOST --run --expect dcs:023N
node scripts/rf-window/tune-latency.mjs --host HOST --apply --count 20 --step-hz 100000
```

In protected mode set `WAVEKIT_RF_BEARER_ENV` to the name of an environment variable
that holds a machine bearer.

## Profiling

Measurement-only tools for the core's main thread and spectrum path; never CI gates.

- **`profile-spectrum-main.ts`**: starts an isolated scratch core (`nice -n 10`,
  `--cpu-prof`) with a fresh tmp config and state dir, an in-process fake rtl_tcp on an
  ephemeral loopback port (seeded synthetic CU8 at 2.4 Msps) and one web-like
  WebSocket client (spectrum at 25 Hz, aircraft, activity, status channels). It prints
  WS rates, main-thread event-loop delay and utilisation, and per-thread top functions;
  for the main thread also inclusive time and the caller chains of `structuredClone`,
  Zod `_parse`/`safeParse` and the socket writes. `--load` adds a readsb decoder and live
  demod (csdr engine) whose binaries are the synthetic stand-ins
  `profile-stub-readsb.py` (discards the IQ, serves ~30 SBS lines/s) and
  `profile-stub-csdr.py` (reproduces each stage's byte rate only) on a tmp `PATH`.
  `--count-clones` counts `structuredClone` calls with sampled caller stacks and sizes
  (use with `--no-prof`); `--native-sample` runs macOS `sample` on the core.
- **`profile-cpuprof-top.mjs`**: self, inclusive (`--inclusive`), caller-chain
  (`--callers fn,fn --depth 6`) and subtree (`--focus fn`) tables for any
  `.cpuprofile`; bundle frames are labelled with their `src/` module.
- **`profile-eld-preload.mjs`**: `--import` preload that records an event-loop window
  between two `SIGUSR2` signals.
- **`profile-spectrum.ts`**: offline spectrum pipeline profile (no core). It prints thread CPU
  (`process.threadCpuUsage()`) and wall time apart. `--mode bare --wire` is the total; `--mode stages`
  gives the shares, with the calibrated cost of the clock reads taken off each stage.
- **`profile-frame-path-wasm.ts`**: the Rust frame path (`native/wavekit-chan/examples/frame_path/`)
  as wasm32 in a worker thread, alternated with the native `frame_path_bench` on one IQ scene, on each
  thread's CPU clock. It also compares both builds' power bins with the production JS. The wasm crate is
  a package of its own (`examples/frame_path_wasm`), so the shipped manifest stays as it is; no tool
  beyond a Rust `wasm32-unknown-unknown` target is needed.

```bash
pnpm run build && node scripts/profile-spectrum-build.mjs
node output/bench/profile-spectrum-main.mjs --load [--seconds 45] [--warmup 15] [--keep]
node scripts/profile-cpuprof-top.mjs <file.cpuprofile> --inclusive --callers structuredClone
node output/bench/profile-spectrum.mjs --mode bare --wire [--seconds 30] [--rate 2400000]

RUSTFLAGS="-C target-feature=+simd128" cargo build --release --target wasm32-unknown-unknown \
  --manifest-path native/wavekit-chan/examples/frame_path_wasm/Cargo.toml
cargo build --release --example frame_path_bench --manifest-path native/wavekit-chan/Cargo.toml
node output/bench/profile-frame-path-wasm.mjs --wasm <frame_path_wasm.wasm> --native <frame_path_bench> \
  [--prec f64|f32] [--overlap 0|0.5] [--rate 2400000] [--tracks 99 --track-bins 4] [--agree-frames 2000]
```

The scratch core never connects to anything but the fake: ports 9000, 5173, 8080 to
8082, 15555, 15556 and 18080 are refused for every listener, `WAVEKIT_*` variables are
stripped, the tuner relay is off, and nothing reaches Docker, the Pi or a LAN address.
Output lives in the tmp dir, removed at the end unless `--keep`.

## Python Analysis Tools

- **`auto-capture.py`**: Core capture logic. Connects to `rtlmux` TCP stream, detects signals based on standard deviation threshold block-by-block, and saves IQ data.
- **`dmr-sweep.py`**: Sweeps through gain stages and decimation filters to find optimal parameters for DMR decoding.
- **`analyze-spectrum.py`**: Generates spectrum plots from captured IQ files.
- **`compare-dynamic-range.py`**: Comparative analysis of signal dynamic range.

## Directories

- **`debug_audio/`**: Local storage for captured IQ files and demodulated WAVs. (Gitignored)

### `decode-snapshot.ts`

Decodes a stored CU8 snapshot (`POST /api/sources/:sourceId/iq-snapshot`) offline through the
scanner's own replay chain: `wavekit-iqcap run` cuts a 48 kHz capture per channel and 4 s
window, `wavekit-iqcap replay` filters it to the decoder's channel, and acarsdec or dumpvdl2
runs with the replay transport's configuration. Every decoder line is printed with the
scanner's verdict (CRC-clean or not, identity), then one result per channel. See
[Decode a stored snapshot offline](../docs/engineering/scanner-rules.md#decode-a-stored-snapshot-offline).

**Usage** (bundle first; run where `wavekit-iqcap` and the decoder are on `PATH`, for example
inside the core image):

```bash
node scripts/build-file.mjs scripts/decode-snapshot.ts   # writes dist/decode-snapshot.js
node dist/decode-snapshot.js --file /abs/iq0.cu8 --rate 1024000 --centre 133600000 \
  --channel 133550000 --channel 133725000 --decoder acarsdec [--plan-only]
```

Exit codes: 0 done (decoded or not), 1 a step failed (a tool or the decoder exited nonzero or
was killed by a signal, a pipe to it failed before the step finished, or it took over 60 s),
2 bad arguments, 3 a program is missing. A pipe reset (EPIPE or ECONNRESET) after a step
finished is ignored: a tool that exits after its last command leaves that line unread. Results
print only after each decoder's output is complete (its process closed, not just exited).
