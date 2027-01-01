# Performance rules for contributors

WaveKit runs on modest hosts as well as on a desktop. A full-rate IQ stream at
2.048 Msps is about 4 MB/s of CU8 per source, so a small per-sample cost quickly
becomes a whole core. These rules apply to every change on a hot path: IQ ingest,
fanout, channelizing, spectrum, demodulation, audio output and the scanner's
signal processing. The plan that follows from them is in
[ROADMAP.md, "Performance and native DSP plan"](ROADMAP.md#performance-and-native-dsp-plan-2026-10-17).

1. **Where hot code may live.** Per-sample work over IQ at or above the channel rate
   belongs in Rust under `native/`, behind the per-source engine (`wavekit-chan`).
   TypeScript may do per-block work, and per-sample work only at audio rate
   (48 kHz or less), in a worker or with a measured budget. Do not add new csdr or
   `sh -c` DSP chains.
2. **Main-thread budget.** A feature may add at most 2 ms to the event-loop delay
   p99 at 2.048 Msps. Never run a transform larger than N 16 384 on the main
   thread.
3. **CPU budgets in the spec.** Every hot-path spec states its expected core
   fraction on a desktop reference host and on a Pi 4-class core host, at 2.048
   and 2.4 Msps. Treat differences below about 0.3 core as measurement noise
   ([channelizer capacity report](CAPACITY-2026-10-10-CHANNELIZER.md)).
4. **No per-chunk allocation in steady state.** Preallocate and reuse buffers. Use
   typed-array views instead of `readFloatLE`/`writeInt16LE` loops. `Buffer.concat`
   is for carrying a remainder between chunks, never once per sample block.
5. **Reconfigure without a restart.** Offset, bandwidth, mode and squelch changes
   are in-place state updates: a phase-continuous NCO, and new filter taps that
   keep the delay line. A restart is acceptable only when the sample rate or the
   sample format changes.
6. **Read IQ once per source.** A new consumer asks the per-source engine for a
   channel or an output. It does not add another full-rate fanout branch.
   Exception: the catalogue rtl_433 at capture rates up to 2.4 Msps takes one
   full-rate raw branch. Measured on a Mac (load average 9 to 12), the branch adds
   about 1.5 to 1.8 points of Node CPU and about 0.6 ms event-loop p99 at 1.024 and
   2.4 Msps, with no drops; rtl_433 itself takes 2.6 % of a core at 1.024 Msps. The
   channelizer path it replaces took 13 to 19 % of a core plus 3 to 5 points of
   Node CPU. Raspberry Pi figures are still to be measured.
7. **Measure, then claim.** Each optimisation lands with a bench (`scripts/bench/`
   or `native/*/examples/`), a before/after table in its pull request, and tests
   for chunk-split invariance and equivalence with the implementation it
   replaces.
8. **Licences.** Ideas may come from GPL projects such as SDR++ and csdr, but no
   code is copied or ported line by line; cite the published, textbook algorithm
   in the implementation instead. New Rust dependencies must be MIT or Apache
   licensed (for example `rustfft`). Avoid C DSP libraries with GPL or LGPL terms,
   such as FFTW and VOLK.

9. **Logging on hot paths.** No info or warn line per message, frame, chunk or line.
   Each line is a synchronous stdout write on the main thread, and one `Decoded Message`
   line with its payload was 442 B, so 1,000 outputs/s (SBS at 150 aircraft) would have
   been 38 GB of logs a day. A per-message line is debug or trace. A warning that can
   repeat per message goes through `LogRateLimiter` (`src/utils/logger.ts`): one line per
   key per minute with a `suppressed` count. Volume is reported by one `CountSummary`
   info line per minute (`Decoder outputs in the last minute`, counts per decoder). State
   changes stay at info: start, stop, connect, retune, prune summaries.
10. **WebSocket budget.** A broadcast is serialised once, on the first subscribed
    client, and not at all when nobody subscribes to the channel. Entity updates are
    throttled per entity (aircraft 1 s; vessels, APRS and mesh 2 s), and a message carries
    what changed rather than repeating history: the aircraft trail goes as `trackAppend`
    deltas, the full trail only with the snapshot, `aircraft:new`, `aircraft:lost` and a
    staggered resync every 300 updates. Aim for at most about 100 KB/s per client for the
    aircraft channel at 150 aircraft.

Internal, transferred worker messages on a hot path may use a cheap structural guard
instead of a Zod parse; validate external data and configuration with Zod as
everywhere else.

### Aircraft WebSocket channel (2026-11-01)

`scripts/longevity/ws-payloads.ts`, 150 aircraft with full 100-point trails
through the real tracker, publisher and broadcaster to one counting client, 10 s
real time. "Before" is the pre-change wiring (every tracker update with the whole
state) on the same updates.

| Messages per aircraft per second | Before, bytes/s per client | After, bytes/s per client      | Change  | Load average |
| -------------------------------- | -------------------------- | ------------------------------ | ------- | ------------ |
| 6 (SBS-like)                     | 6,843,001 (809 msg/s)      | 82,120 (148 msg/s, 554 B mean) | −98.8 % | 17.8 → 16.0  |
| 1                                | 1,085,039 (135 msg/s)      | 55,909 (135 msg/s, 415 B mean) | −94.9 % | 15.0 → 14.4  |

The resync adds about 7,300 B / 300 ≈ 24 B/s per aircraft (3.6 KB/s at 150), mostly
outside a 10 s run. Measured on a busy Mac (load averages as shown); compare the
before and after columns, not absolute rates.

## Branch marks in signal time (2026-10-30)

At 2.4 Msps CU8 (4.8 MB/s) the core logged frequent "Branch congested" warnings,
mostly on the channelizer input branch, with no source loss. Every fanout branch
then had a fixed 256 KiB mark: 128 ms of signal at 1.024 Msps but only 54.6 ms at
2.4 Msps. A branch congests once both sides of its PassThrough and the consumer's
pipe are full: 2 × 262 144 + 65 536 = 589 824 bytes, 122.9 ms of signal. After a
hold, the burst absorber released into a branch only at Node's `drain` (writable
side empty), so each catch-up cycle moved about one mark. That kept pace with the
source only if the consumer woke within `mark / rate − mark / consumer rate`:
54.6 − 18.2 ≈ 36 ms for a consumer at 3× real time. On a loaded host, wake-ups
take longer, catch-up falls below real time, and the 2 s absorber ring overflows,
which loses samples on every branch.

Now:

- A branch without an explicit mark holds `DEFAULT_BRANCH_BUFFER_MS` = 250 ms per
  side at the fanout's byte rate (`FanoutManager.setByteRate`), clamped to
  [256 KiB, 16 MiB]. That is 1 200 000 bytes at 2.4 Msps and 512 000 at 1.024 Msps.
  A branch congests after 2 × 1 200 000 + 65 536 bytes, 513.7 ms of signal.
- The live-demod branch asks for the derived 250 ms mark (`highWaterMarkMs`), so
  `setByteRate` resizes it like a decoder branch; it is still replaced when the
  live demodulator restarts on a rate change, so the new run never reads samples
  at the old rate. The channelizer input sizes itself from the source caps.
  `channelizer.inputHighWaterMark` is now a floor.
- The source router calls `setByteRate` with the sample rate × IQ frame bytes
  whenever it learns a source's caps (connect, `caps-changed`, a new per-source
  fanout), so decoder, relay and audio-monitor branches get 250 ms too. Audio caps
  have no IQ frame and keep the 256 KiB floor.
- A rate change resizes existing derived marks (512 000 ↔ 1 200 000 bytes between
  1.024 and 2.4 Msps); explicit byte marks never change. A `PassThrough`'s own mark
  is fixed at construction, so the resized mark is a soft mark: the fanout's
  congestion check compares the writable backlog with it instead of trusting
  `write()`, and the episode's low-water poll ends drop-mode when no `'drain'` is
  pending. Recreating the streams instead would have meant re-attaching every
  consumer (decoder stdin pipes among them) on each retune. The readable side keeps
  its construction mark, so until the consumer restarts a branch resized from
  1.024 to 2.4 Msps congests after 512 000 + 1 200 000 + 65 536 bytes (370.3 ms),
  and one resized down after 1 200 000 + 512 000 + 65 536 (868 ms at 1.024 Msps).
- A drop-mode episode ends at half the mark (polled every 10 ms while it lasts,
  and stopped when the branch is removed or its stream closes), not only at an
  empty writable side. Waiting for empty meant consuming about two
  marks after a stall, 500 ms of signal at 2.4 Msps, which tripped the absorber's
  500 ms laggard exclusion.
- Entering drop-mode logs at debug, because with an absorber it loses nothing.
  The warning "Branch congested, dropping input" fires on the first chunk
  actually dropped in an episode.

Bench: `scripts/bench/fanout-headroom.ts`. It paces synthetic CU8 through the real
fanout and absorber into a `wavekit-chan` channelizer (4 narrowband channels), a
`wavekit-chan` NFM demod (the Rust live engine) and an emulated readsb IQ consumer
(0.35 core at the rate). `--hogs N` adds busy-loop processes, `--stall-ms` adds
SIGSTOP stalls, and `--marks legacy` restores the fixed marks.
The deterministic counterpart is `tests/unit/core/fanout-branch-headroom.test.ts`.

Throughput ceiling (unpaced, 2.4 Msps; Mac i5, 8 threads, shared with other work):

| Consumer                   | Load average | CPU s per Msample | Core at 2.4 Msps | Headroom, no hogs | Headroom, 8 hogs |
| -------------------------- | ------------ | ----------------- | ---------------- | ----------------- | ---------------- |
| channelizer, 4 channels    | 20 / 65 / 48 | 0.13              | 0.31             | 3.0× / 2.8×       | 0.97×            |
| channelizer, DSP pool      | 60–250       | 0.13–0.15         | 0.32–0.35        | 3.1× to 5.5×      | 2.3× to 3.3×     |
| Rust live demod (NFM)      | 20 / 65 / 48 | 0.076             | 0.18             | 5.9× / 5.1×       | 2.7×             |
| readsb IQ (emulated, 0.35) | 65 / 48      | n/a               | 0.31             | 2.5×              | 1.3×             |

Paced 2.4 Msps, 15 to 20 s per run, legacy and new marks alternated (one-minute
load average at the end of each run):

| Case                     | Marks             | Runs | Load average | Drop-mode entries (channelizer / live / readsb) | Longest hold | Bytes lost                       |
| ------------------------ | ----------------- | ---- | ------------ | ----------------------------------------------- | ------------ | -------------------------------- |
| 8 hogs                   | 256 KiB           | 5    | 62–107       | 462 / 0 / 1                                     | 19.9 s       | 26.5 MB absorber overflow, 1 run |
| 8 hogs                   | 250 ms            | 5    | 85–131       | 93 / 0 / 0                                      | 15.9 s       | 0                                |
| SIGSTOP 150 ms every 1 s | 256 KiB           | 1    | 118          | 52 / 28 / 15                                    | 1.6 s        | 0                                |
| SIGSTOP 150 ms every 1 s | 250 ms            | 1    | 99           | 0 / 0 / 0                                       | 0            | 0                                |
| SIGSTOP 300 ms every 1 s | 256 KiB           | 2    | 175–187      | 705 / 31 / 4                                    | 13.3 s       | 16.1 MB absorber overflow, 1 run |
| SIGSTOP 300 ms every 1 s | 250 ms, low water | 2    | 171–212      | 80 / 1 / 58                                     | 8.5 s        | 12.6 MB, channelizer branch only |
| no hogs, no stalls       | either            | 2    | 64–80        | 0 / 0 / 0                                       | 0            | 0                                |
| 8 hogs, 1.024 Msps       | 256 KiB           | 1    | 129          | 0 / 0 / 2                                       | 0.1 s        | 0                                |
| 8 hogs, 1.024 Msps       | 250 ms            | 1    | 155          | 0 / 0 / 0                                       | 0            | 0                                |

The channelizer branch congests first in every run. The paced figures are noisy:
other processes on the host kept the load average between 60 and 210 on 8
threads. Read them for the direction and the mechanism, not for exact counts.

Two limits remain:

- Above about 1.0× headroom the larger marks only absorb stalls. Under 8 hogs,
  `wavekit-chan`'s single DSP thread got about 0.32 core, and 4 channels at
  2.4 Msps need 0.31. Sustained load at that level turned into input loss whatever
  the buffer. The DSP pool below fixes this for the channelizer.
- The csdr live-demod chain (the default engine, and the fallback for a mode or
  format Rust does not take) was not measured here because csdr is not on the bench host. It runs three
  processes and moves 19.2 MB/s of complex float between them at 2.4 Msps; the Rust
  engine needs 0.18 core.

## Digital voice pipe reads

The Docker build patches the pinned dsd-fme decoder for WaveKit's
non-interactive `/dev/stdin` pipe. At 48 kHz it used to make 48,000 reads
per second. When the input buffer runs out, the decoder asks Linux how many
bytes are queued (`FIONREAD`) and takes up to 128 complete samples. WaveKit
is the only reader. With fewer than two bytes or an unavailable count it
requests one sample as before. The SoX stream, including its header, still
goes through libsndfile. Other input devices and regular files are unchanged.

On a loaded Mac running Linux amd64 in Docker (two CPUs, libsndfile 1.2.0),
five decoders each consumed 5,760,044 bytes in every 60 s run. One received
a repeating synthetic DMR call, four received seeded noise. All used
`-i /dev/stdin -fs -o null`. Runs alternated order in each successive pair.
The table reports the five processes' combined user and system CPU seconds
from `wait4` divided by 60, excluding the feeder and SoX.

| Pair | First run | Original (cores) | Patched (cores) | Saved (cores) |
| ---- | --------- | ---------------- | --------------- | ------------- |
| 1    | Original  | 0.387            | 0.217           | 0.170         |
| 2    | Patched   | 0.430            | 0.223           | 0.207         |
| 3    | Original  | 0.464            | 0.202           | 0.262         |
| 4    | Patched   | 0.452            | 0.243           | 0.209         |
| 5    | Original  | 0.466            | 0.249           | 0.217         |
| 6    | Patched   | 0.337            | 0.215           | 0.123         |

The median paired saving was 0.208 core. Each decoder made 23,906–23,908
reads per minute instead of 2,880,022, measured with `/proc/<pid>/io`.
The CPU measurement includes availability checks. These numbers apply to
the isolated decoders on this host. Load and pipe write sizes affect the gain.

On identical paced inputs the decoder text (except clock stamps) and UDP
audio packets matched for both DMR slots, privacy-marked DMR, P25, YSF,
D-STAR, NXDN48, NXDN96, noise and silence. The privacy-marked call sent only
zero samples. The test also splits samples across writes, pauses for 150 ms,
ends mid-sample and sends SIGTERM followed by pipe closure. Both binaries
emitted nonzero DMR audio at input sample 27,971 with the pipe still open,
whether the last write contained one sample or 63. This checks for an extra
input wait independently of scheduler jitter.

To reproduce, use the same Linux runtime and libraries for both binaries.
Build the `dsd-fme-build` target with and without the patch at the same
`DSDFME_REF`. In an isolated container with Python 3, Node, SoX and the
repository's `scripts/fixtures` and `scripts/bench` directories, run

```sh
python3 scripts/bench/dsd-fme-reads.py /path/to/original /path/to/patched --pairs 6
```

Omit `--pairs 6` for the output and timing checks alone.

## Live demod input reads (2026-10-30)

The Rust live engine is one `wavekit-chan` process with a demod channel. It read
stdin in 1 024-sample blocks (2 048 bytes), about 2 340 reads a second at 2.4 Msps,
each a fresh buffer handed to the main thread, which then built two fresh sample
vectors: about 4 700 wake-ups and 7 000 allocations a second. Now:

- `LIVE_DEMOD_BLOCK_SAMPLES` = 16 384, the channelizer's size. The reader waits once
  after a short read (`input.rs`): up to min(block, 32 768) bytes' time at the input
  rate, capped at 20 ms, plus scheduling. The DSP is a
  stream, so the audio does not depend on the split (the A/B and the chunk-split
  properties pass unchanged); a retune or squelch change applies between reads, so
  it can land up to one block later in the input.
- The stdin reader takes its buffers back from the main thread through a bounded
  return channel (`INPUT_BUFFERS` = 3: one being converted, one queued, one being
  read into), and the converted I/Q vectors are kept between blocks.

Paced bench, live demod alone (`fanout-headroom.ts --channels 0 --readsb-core 0
--seconds 15`), NFM, Mac i5 with 8 threads shared with other work. "before" is the
previous build at 1 024 samples, "after-1024" this build forced to 1 024
(`--live-block 1024`), "after" this build at the new default. Three runs each,
alternated; one-minute load average after each run:

| Rate       | Build      | Cores (per run)     | CPU s per Msample | Load average (1 min) |
| ---------- | ---------- | ------------------- | ----------------- | -------------------- |
| 1.024 Msps | before     | 0.073, 0.080, 0.080 | 0.074–0.081       | 34, 14, 15           |
| 1.024 Msps | after-1024 | 0.075, 0.083, 0.078 | 0.076–0.084       | 31, 16, 14           |
| 1.024 Msps | after      | 0.043, 0.054, 0.047 | 0.044–0.055       | 24, 17, 14           |
| 2.4 Msps   | before     | 0.160, 0.170, 0.181 | 0.069–0.078       | 21, 15, 12           |
| 2.4 Msps   | after-1024 | 0.159, 0.157, 0.163 | 0.067–0.070       | 17, 12, 9            |
| 2.4 Msps   | after      | 0.095, 0.091, 0.097 | 0.039–0.042       | 14, 17, 15           |

No run dropped bytes. The block size is the win, about 40 % less CPU at both
rates; buffer reuse alone is within the noise, so the cost was per read, not per
allocation. csdr is not on
the bench host, so it is not in the table.

Live CPU A/B against csdr (2026-10-30, one RTL-SDR receiver, NFM at 1.024 Msps): three
60 s windows per engine, process CPU (utime + stime) of the live-demod processes only,
host load average 5 to 13.

| Engine                                                                       | Cores (per window)  |
| ---------------------------------------------------------------------------- | ------------------- |
| Rust live demod, 16 384-sample reads                                         | 0.071, 0.077, 0.077 |
| csdr chain (convert, firdecimate 41, fmdemod, dcblock, gain, limit, convert) | 0.045, 0.044, 0.051 |

Rust still costs about 55 % more CPU than the csdr chain, so csdr is the default
engine and Rust is opt-in (`liveDemod.engine: rust`).

## Channelizer DSP threads (2026-10-30)

Profile first (`native/wavekit-chan/examples/chan_bench.rs`, one thread, 2.4 Msps,
the bench's 12.5 kHz channel at 48 kHz cu8): about 28 ns of DSP per input sample
per channel, 0.028 CPU s per Msample. The NCO takes 6.5 ns, the first
decimate-by-2 stage (11 taps at 2.4 Msps) 11 ns, the next two 5.4 and 2.6 ns,
the 16/25 stage (973 taps at 75 kHz) under 1 ns. The cu8 input conversion,
shared by all channels, took 3 ns per sample.

A SIMD FIR does not pay much for this narrow channel (it pays for a wide one; see
[Wide channels](#wide-channels-2026-11-06)). The long filter is already cheap. The short
half-band stages are dominated by per-output overhead rather than multiplies,
and the NCO is a serial phasor recursion between absolute resyncs.
The channels themselves are independent, so the channelizer now runs
them in parallel:

- `wavekit-chan` keeps a pool of `min(available_parallelism / 2, 3)` helper
  threads (`dsp_pool::dsp_helpers`): half the host at most. With the main thread
  that is at most 4 DSP threads on an 8-thread desktop. A 4-core Pi gets 2
  helpers (3 DSP threads, one core left for the live demodulator, decoders and the
  core), a 2-thread host 1, and a 1-core host none, which is the old serial loop.
  The helpers start on the first block worth splitting. There is no configuration
  key; `--dsp-helpers N` or the environment variable `WAVEKIT_CHAN_DSP_HELPERS=N`
  overrides the count (the argument wins). N is a non-negative integer, clamped to
  3; `0` is the serial loop. An invalid environment value is ignored with a line on
  stderr, an invalid argument fails startup. The core passes no argument, so on a
  container host set the variable in the core's environment: `wavekit-chan` inherits it.
- A block of at least 2 048 input samples (`PARALLEL_MIN_SAMPLES`) with two or
  more channels open is split: each channel's engine moves to whichever thread
  takes it, runs the whole block and moves back. The main thread takes jobs too,
  so a helper that is slow to wake is expected to cost little, and in the runs
  below every pooled run had more headroom than every serial run at the same
  hog count. That is measured, not guaranteed: a helper descheduled while it
  holds a claimed job delays the block until the host runs it again. Handing a
  job to a helper and back costs about 12 µs, against about 60 µs of DSP for
  2 048 samples on one narrowband channel. Smaller blocks stay on the main
  thread. The job list, result slots and each job's output and event buffers
  are kept between blocks, so a steady stream of pooled blocks does not
  allocate them again (`pooled_blocks_reuse_their_buffers_after_warm_up`).
- Output is byte-identical to the serial loop. A channel runs every block in
  order on one thread at a time, and queueing and events then follow the serial
  channel order. The equivalence property
  `dsp_pool_output_and_events_match_the_serial_loop` compares queue bytes,
  counters and events of a pooled and a serial runtime over random IQ and demod
  channel sets, random block splits and random queue drains between blocks,
  including the drop runs that shutdown closes. The pinned Intel macOS output
  hashes in `channel.rs` still match.
- The cu8 input conversion uses a 256-entry table built at compile time from the
  same expression, so it is bit-identical (tested for every byte).

Unpaced, 2.4 Msps, 4 channels, base (head before the pool) and pooled builds
alternated, 3 runs each, 12 s per run. The host was shared with other work, at a
one-minute load average of 60 to 250 on 8 threads:

| Build  | Hogs | Headroom per run    | CPU s per Msample | Load average (1 min, after) |
| ------ | ---- | ------------------- | ----------------- | --------------------------- |
| serial | 0    | 1.18×, 1.88×, 1.34× | 0.128–0.134       | 64, 221, 211                |
| pooled | 0    | 3.13×, 5.52×, 3.38× | 0.132–0.140       | 159, 167, 234               |
| serial | 8    | 0.95×, 1.06×, 1.07× | 0.129–0.132       | 219, 166, 231               |
| pooled | 8    | 2.56×, 3.28×, 2.29× | 0.132–0.146       | 237, 188, 251               |

The serial runs with no hogs fall below the 3.0× in the table above because the
host was far busier this time. The pool costs 3 to 10 % more CPU per Msample
(hand-off, and the threads contending for cache). Paced 2.4 Msps with 8 hogs for
15 s at a load average of about 280: the serial build entered drop-mode 62 times
and lost 12.2 MB to absorber overflow, the pooled build entered it 0 times and
lost nothing.

### Decimation by two (2026-12-28)

For L = 1 and M = 2 the FIR now advances two samples at a time with a single
coefficient slice. An odd block leaves the next window one sample into the
following block. The dot products and the 128-tap AVX pairing threshold are
unchanged. Use `examples/chan_bench.rs` with `1024000 48000 12500 6250` to
inspect the four stages for a voice channel.

On a Xeon 6975P-C, six channels sharing 1.024 Msps of synthetic CU8 (five voice
with AFC and one paging, all 48 kHz CF32) took 125.9 → 112.4 ms of thread CPU
per IQ second with AVX and 113.5 → 87.5 ms with the portable kernel. These are
medians of eight alternating release comparisons on one thread, including input
conversion and output encoding. Both paths won all eight pairs with identical
output bytes. The relative cost of AVX on short filters may differ by host.

The IQ channel now mixes shared input directly into its first FIR history.
It advances two complete 4,096-sample spans together when possible. Each starts
at its own absolute phasor resync and keeps its serial order. Partial spans stay
serial. These timings used the portable dot for divide-by-two filters below
128 taps on x86-64.

On a Xeon 8573C with the same six-channel workload, this combination reduced
the median from 139.4 to 120.9 CPU ms per IQ second (13.3%, eight wins in
eight alternating release comparisons). All encoded bytes matched. The
portable change alone took 136.4 ms and paired mixing alone took 138.0 ms.
These results include neither the decoder processes nor socket I/O.

On x86-64 with AVX2, the 11-, 13- and 15-tap divide-by-two filters
compute eight outputs together in groups of 64. Each lane follows the same
multiplication and addition order as the portable dot. Incomplete groups,
other lengths below 128 taps and hosts without AVX2 use the portable dot
for these short halvings. Longer filters and other ratios still use AVX
where available.

### Sharing the first two IQ filters

At 1.024 and 2.4 Msps an IQ receiver installed alone starts on the direct
path. If other receivers close, the last receiver can stay on a split path.
Later opens can share a mixer and two halvings at fixed centres spaced
0.15 times the input rate. Each channel's full bandwidth and transition
must fit inside a radius of 0.0875 times that rate. The output rate must
be at most one eighth of the input rate. Other channels keep the direct
chain. The fine mixer, remaining filters, AFC and queues stay private.

Each receiver starts with empty filters. A late open can synchronise its
oscillator with a peer at the same centre and divide-by-four phase. After
381 input samples both filter histories have filled from the new stream.
At the next block boundary the receivers can share work only if their
oscillators, filter phases and histories match bit for bit. A retune
preserves the receiver's own history. A reset clears it. Both start
another private interval before the next comparison.

The output count stays at the floor of input count times the rate ratio.
The filter change can shift the signal by at most two output samples.
The actual fractional delay is in `opened.groupDelaySamples`. No block
waits for future input. IQ bytes can differ from the direct chain.

A six-channel prototype on an AMD 9V74 at 1.024 Msps took 122.9 → 84.9
CPU ms per IQ second with spread channels and 140.4 → 73.5 with nearby
channels (eight alternating pairs each). It chose groups from the complete
list before processing. An earlier live implementation measured 113.3 → 90.2
and 110.0 → 70.3 respectively. Those figures predate the private startup
interval. Savings depend on opening order, alignment and time between resets.

## Channelizer input reads and restarts (2026-11-06)

A read returns what stdin holds, and each read woke the reader, the main thread, the DSP
helpers and every channel's writer. The cost followed the source's chunk size rather than the
work. Now:

- **The reader waits once after a short read** (`native/wavekit-chan/src/input.rs`), so stdin
  collects the rest of the block with nothing running. The target is `min(block, 32 768)` bytes. Node
  gives the child a Unix socket (libuv's `"pipe"` stdio is a socketpair), so no pipe size sets it: a
  kernel buffer smaller than the target only holds the writer back in the parent's branch during the
  wait, which loses nothing. Linux is not measured here. The wait is the target's time at the input rate, capped at
  20 ms (`MAX_INPUT_HOLD`): 16 ms at 1.024 Msps, 8 ms at 2.048 Msps, 6.83 ms at 2.4 Msps. That is
  the added latency bound for a sample, plus however late the host wakes the thread. A read that
  already holds the target does not wait, so a backlog drains at full speed, and an idle source
  blocks in `read` as before. After the wait the reader never blocks, so a stalled source cannot
  hold bytes longer than one wait. Output does not depend on the split (chunk-split properties in
  `input.rs`, `tests/process.rs`, and the existing serial/pool equivalence).
- **An IQ channel keeps its buffers between blocks.** `ChannelDsp::run_chain` allocated about
  400 KB per channel per 16 384-sample block (a working pair per stage, halving down the chain).
  `tests/channel_allocations.rs` now holds that at zero allocations once warm. On the Mac below the
  gain at whole-block chunks is within noise. On Linux, glibc may return and refault that memory per
  block; that has not been measured.
- **The live demodulator waits too.** It runs the same reader at the same 16 384-sample block, so
  its target is 32 768 bytes and the hold above applies to it: 6.83 ms at 2.4 Msps, 8 ms at
  2.048 Msps, 16 ms at 1.024 Msps and 20 ms below 819.2 ksps, plus however late the host wakes the
  thread. This is arithmetic from the target and the rate, not a measurement of audio latency.
- **A capture-centre move no longer restarts the process.** Centre was part of `capsDiffer`, so
  every retune ended the generation, even with no channels open. Now only a rate or format change
  does (rule 5). A centre move sends one `recenter` control line. Open channels are still
  invalidated and re-requested, because a decoder's request may follow the centre and only the
  decoder can recompute it. A request still in flight is answered the same way, so it is computed
  again rather than granted for the old centre. A process left with no channels waits 6 s after the
  latest move for its decoders to come back, and at most 12 s after the first move since its last
  grant: a sweep with no grants retires it there rather than feeding it the whole byte rate for as
  long as it sweeps. The next request then costs one respawn, as every move did before.
- **`recenter` carries its position in the input.** Control and stdin are read independently, and
  old-centre IQ can sit in a burst absorber, the branch, the stdin socket and the reader when the line
  arrives. `atInputBytes` is the fanout's count of bytes it delivered to the branch (accepted minus
  dropped, the same count `mark-gap` uses) plus what the source's absorber holds, read once the
  synchronous distribution a move may have landed in has finished, since until then the chunk in hand
  is in neither count. So the line goes out in a microtask, and an `open` waits for it. It is the stdin
  position of the first byte after the move, except when the absorber's release drops held bytes
  for a lagging channelizer branch: then it is late by those bytes, at most the absorber's capacity,
  and a reopened channel starts that far into the new centre. It errs late and never early. The
  process applies the move when its input reaches that byte, splitting the block there, and a
  channel opened after the line receives no sample before it. A position already passed applies at
  once. Moves apply in order; 512 may wait, 24 bytes each. That is a safety cap, not a proved limit.
  At 2.048 Msps with the defaults the position can be ahead of the input by the absorber's
  8 192 000 B, the branch's 2 × 1 024 000 B, the stdin socket's 212 992 B (Node's `"pipe"` stdio is a
  socket; Linux's default `wmem_default`, not measured here), the reader's 32 768 B and the settle
  margin below, 143 360 B, in all 2 595 ms: 519 moves at 5 ms apart, past the cap, and 15 at a real
  185 ms hop. A larger absorber or input mark, a shorter settle or unpaced retunes can pass it, and
  the silence watchdog does not stop that, because a lagging reader that progresses stays alive.
  Past the cap, or on a process with a demod channel, the process answers `recenter-refused` and the
  parent retires the generation. So does a position the parent cannot trust.
- **A reopened channel skips 35 ms of input after a move (`RECENTER_SETTLE_MS`).** The caps change
  only once the frequency command is written (`writeFrequency`), so IQ from before the tuner moved
  arrives after the position the parent counts, and a restart's spawn time no longer hides it. The
  line's position is 35 ms of input later, so the process discards that IQ by stream position and no time is
  spent waiting. 35 ms is a heuristic, the assumed 30 ms marker counter run plus the default 5 ms
  `pllSettleMs`; no real tuner's command-to-clean-IQ latency was measured. A channel opened at least 35 ms of input after the move loses nothing, and no production consumer opens
  sooner: decoders reopen after a 300 ms debounce, and a scanner channel tap only after a track
  passes. So a larger margin would cost nothing today either; 35 ms stays until a real latency is
  measured, because any other figure would be just as assumed. What arrives later than the margin
  still reaches a channel opened at the move, as noise at its start: old-centre output is the lateness
  minus 35 ms (one synthetic stream at 2.048 Msps, real binary, paced):

  | IQ late by, ms | Opened at the move, ms | Older restart on every move, ms | Opened 135 ms later, ms | Older restart, 135 ms later, ms |
  | -------------- | ---------------------- | ------------------------------- | ----------------------- | ------------------------------- |
  | 35             | 0                      | 19–21                           | 0                       | 0                               |
  | 50             | 13                     | 36                              | 0                       | 0                               |
  | 100            | 63                     | 84–88                           | 0                       | 0                               |
  | 150            | 113                    | 135                             | 15–23                   | 4                               |
  | 300            | 263                    | 284–287                         | 164–167                 | 152–155                         |

  A process lagging behind its input keeps the old IQ it has not read, and a channel starts at the later
  of the line's position and its input position, so with a lag a channel opened after the move can get
  a head that it would not otherwise: 27 ms in one of 18 runs for IQ 64 ms late and a process stopped
  until 155 ms after the move. A link slower than that, which the 300 ms and 1000 ms timer settles exist
  for, is not covered, and neither is a real tuner: what it does to scanner channel-tier evidence is
  not tested.

- **IQ held at a generation's start is skipped too.** A restart does not discard what an absorber
  holds: it goes to the new branch. So when the count is above zero, a `recenter` on the unchanged
  centre precedes the first `open`, and the channel starts after those bytes. No margin is added
  there, because no move is known and a spawn takes the time anyway.
- **A binary without `recenter` is restarted, never sent the line.** It would ignore it and mix
  against the old centre: a healthy decoder on the wrong frequency. `ready` carries `"recenter":
true`; a process whose `ready` does not gets the old restart on each move, with one warning per
  source. A move before `ready` is not sent either: it finds no active process, and the request
  that spawned it compares the centre once `ready` has told it which kind it has. A process that
  offered it answers each move with `recentered`, in order, with the line's values. A line it could
  not parse (`rejected` with no id) or an answer out of order retires it at once. So does input
  acknowledged past a move's position by the larger of 1 s of input and 4 blocks with no answer:
  4 096 000 B at 2.048 Msps. These are bytes, so a stalled host or source spends none of them. The
  position already includes the 35 ms margin, which such a process does not discard, so the most wrong
  IQ it can give is those bytes plus 35 ms of input, plus the 100 ms a `progress` line can wait.
  More than 1024 unanswered moves retire it as well. The image build rebuilds the crate whatever the
  mtimes and fails if the installed binary's `ready` lacks the capability.
- **`tests/integration/channelizer-recenter-real-binary.test.ts` runs the real binary under the real
  manager**, with tones naming each centre. It skips when `WAVEKIT_CHAN_BIN` is unset and fails when it names a missing file; its
  header has the commands.

`native/wavekit-chan/examples/paced_load.py`, a real binary with paced noise on stdin and a separate
consumer process, 12 s per run; ranges are repeated runs, with the 1 448 B, 4 096 B and 512 kHz rows
alternated between builds. One-minute load average 6 to 19 on a Mac i5 with 8 threads. Child CPU in ms
per second of IQ (user + system). This host cannot show a Linux page-fault effect: minor faults stayed
at about 120 to 480/s in both builds.

| Rate, channels                  | Chunk, bytes | Before, user + sys | After, user + sys | Voluntary switches/s, before → after |
| ------------------------------- | ------------ | ------------------ | ----------------- | ------------------------------------ |
| 1.024 Msps, 12 × 48 kHz         | 65 536       | 382 + 28           | 361 + 25          | 33 → 33                              |
| 1.024 Msps, 12 × 48 kHz         | 8 192        | 423 + 87           | 369 + 28          | 251 → 18                             |
| 1.024 Msps, 12 × 48 kHz         | 4 096        | 449–474 + 139–158  | 366–375 + 26      | 500 → 10                             |
| 1.024 Msps, 12 × 48 kHz         | 1 448        | 508–523 + 229–268  | 369–372 + 26–28   | 1 390 → 2                            |
| 1.024 Msps, 4 × 48 kHz          | 4 096        | 186 + 89           | 128 + 15          | 497 → 8                              |
| 2.4 Msps, 12 × 48 kHz           | 65 536       | 831 + 64           | 846 + 56          | 73 → 75                              |
| 2.4 Msps, 12 × 48 kHz           | 4 096        | 1 032 + 307        | 835 + 59          | 1 159 → 17                           |
| 1.024 Msps, 4 × 512 kHz         | 4 096        | 1 043–1 075 + 86   | 975–1 047 + 24    | 500 → 260                            |
| 1.024 Msps, 4 × 512 kHz         | 65 536       | 1 008–1 010 + 22   | 974–1 040 + 22    | 284 → 285                            |
| 1.024 Msps, 8 × 48 kHz, 4 idle¹ | 4 096        | 471 + 128          | 368 + 24          | 502 → 10                             |
| 1.024 Msps, 12 stalled²         | 4 096        | 464 + 57           | 358 + 13          | 502 → 12                             |

¹ Four more channels that no client ever connects to; a slow consumer on the rest. ² Connected,
never reads, so every queue overflows.

CPU no longer depends on the chunk size. 64 KiB chunks are within noise, as expected: they were
already whole blocks. The 4 × 512 kHz rows show what was left: a wide channel was about 0.25 core of
DSP user time at 1.024 Msps here (300 kHz wide, 5 kHz transition), so channel width, not wake-ups,
set the floor for such a layout. [Wide channels](#wide-channels-2026-11-06) explains and cuts it.

## Wide channels (2026-11-06)

**The last stage's filter sets the cost, and it scales with output rate × stage input rate ÷
transition.** Kaiser's length at 66 dB is 4.04 × r / tr taps per phase for a stage with input rate r
and transition tr, and each output takes two dots of that length (I and Q), so a stage costs about
`2 × out × 4.04 × r / tr` multiplies per second. Check: 1.024 Msps to 512 kHz at 5 kHz is 847 M (829
taps, 849 M); 64 kHz to 48 kHz at 2.5 kHz is 10 M. A decoder's 5 % rule, tr = out / 40, makes that
323 × r: a narrow channel reaches its last stage at about 64 kHz, a wide one at 1 MHz or more. Chunk
size and wake-ups do not enter it.

**The 5 kHz transition was the bench's, not production's.** Decoders derive the request from their
output rate. The wide requests come from dumpvdl2, `rtl_433` and AIS-catcher, one channel per decoder
instance, and none asks for 5 kHz: dumpvdl2 at 1.024 Msps asks for 512 kHz with a 12.8 kHz transition
(325 taps, not 829). LoRa and readsb do not use the channelizer. The catalogue `rtl_433` takes the raw capture
up to 2.4 Msps (rule 6) and opens no channel, so its row below applies only to an operator's
`useChannelizer: true` decoder. A 1 MHz request from 1.024 Msps has no plan and is refused earlier, as
outside the capture.

**The FIR now runs I and Q and two consecutive outputs side by side, on AVX** (`dots_avx` in
`native/wavekit-chan/src/stages.rs`). One accumulator is limited by its add's latency, about 4 cycles
per 8 taps, whatever the vector width; each lane's sum must stay in order to keep its bits, but
separate outputs do not depend on one another. Per tap, on one 829-tap dot pattern (best of 9, load
average about 8): 0.165 ns for the previous `dot`, 0.118 for one AVX accumulator, 0.077 for I and Q
together, 0.047 with two outputs. Two outputs need at least 128 taps per phase: at 53 taps they cost
more than one, at 185 less.

The output is bit-identical for finite input. `wavekit-chan` takes `cu8` only, and each byte converts to a finite value. `wavekit-iqcap replay` can read non-finite floats from a damaged file, and there only a NaN's payload can differ, between kernels and between block splits. Same 8 lanes, same order, IEEE add and multiply, and no fused
multiply-add, which would round once where `dot` rounds twice. The kernel is picked once per block
from the CPU, so a host's CPU changes the cost and never the output. Tests: the kernels against `dot`
on random lengths up to 69 with far-apart magnitudes, a pair of values that separates fused from unfused
rounding (substituting FMA fails three tests), stages against the reference loop on both sides of 128
taps, and the pinned output hashes in `channel.rs` and `dsp_pool_output_and_events_match_the_serial_loop`
unchanged. Without AVX, and on arm64, stages run the previous `dot`; arm64 has not been measured.

`chan_bench` per request (`-- FS OUT BW TR [SECONDS]`), one thread, 3 s of noise, previous and this
build alternated 3 times. The output hash matched in every run. Share of a core at the capture rate:
the sum of each stage's fastest block ("fastest" below, not one observed block), which preemption does not inflate, and the median of the mean. One-minute load
average 26 to 21.

| Decoder request                  | Capture, Msps | Out, bandwidth, transition (Hz) | Per-phase taps, longest stage | M multiplies/s | Before: fastest, mean | After: fastest, mean |
| -------------------------------- | ------------- | ------------------------------- | ----------------------------- | -------------- | --------------------- | -------------------- |
| The earlier bench, not a decoder | 1.024         | 512 000, 300 000, 5 000         | 829                           | 849            | 0.148, 0.194          | 0.047, 0.062         |
| dumpvdl2                         | 1.024         | 512 000, 300 000, 12 800        | 325                           | 333            | 0.065, 0.088          | 0.025, 0.034         |
| AIS-catcher                      | 1.024         | 384 000, 364 800, 9 600         | 217                           | 201            | 0.049, 0.063          | 0.021, 0.027         |
| direwolf                         | 1.024         | 48 000, 47 424, 288             | 899                           | 111            | 0.034, 0.043          | 0.020, 0.026         |
| multimon-ng                      | 1.024         | 48 000, 12 000, 2 500           | 105                           | 32             | 0.021, 0.026          | 0.016, 0.021         |
| dsd-fme                          | 1.024         | 48 000, 12 500, 6 250           | 43                            | 26             | 0.020, 0.026          | 0.016, 0.021         |
| acarsdec                         | 1.024         | 24 000, 12 000, 6 000           | 23                            | 24             | 0.020, 0.026          | 0.016, 0.021         |
| rtl_433, `useChannelizer` only   | 2.4           | 1 000 000, 950 000, 25 000      | 195                           | 498            | 0.118, 0.147          | 0.056, 0.074         |
| dumpvdl2                         | 2.4           | 1 050 000, 300 000, 26 250      | 185                           | 424            | 0.102, 0.132          | 0.053, 0.069         |
| AIS-catcher                      | 2.4           | 384 000, 364 800, 9 600         | 253                           | 258            | 0.084, 0.101          | 0.046, 0.060         |
| direwolf                         | 2.4           | 48 000, 47 424, 288             | 843                           | 138            | 0.060, 0.074          | 0.041, 0.049         |
| multimon-ng                      | 2.4           | 48 000, 12 000, 2 500           | 122                           | 63             | 0.047, 0.056          | 0.037, 0.049         |
| dsd-fme                          | 2.4           | 48 000, 12 500, 6 250           | 49                            | 56             | 0.046, 0.054          | 0.037, 0.044         |
| acarsdec                         | 2.4           | 24 000, 12 000, 6 000           | 26                            | 53             | 0.043, 0.055          | 0.037, 0.045         |

Narrow channels gain about 20 %: what is left there is 4.9 ns per input sample in the NCO, a serial
recursion, and the first short half-bands, per channel, because each channel mixes first. Summing the
means, the 6 default-path requests at 2.4 Msps go from 0.47 to 0.32 core (0.62 to 0.39 with the operator `rtl_433` row), and the 6 at 1.024 Msps from 0.27 to 0.15. This is one channel per request, not a live total: a decoder can hold several narrow channels, up to 33 for paging.

`paced_load.py`, the whole process with a consumer, 15 s per run, previous and this build alternated:

| Channels at 1.024 Msps, chunk 65 536 B | Previous, user + sys ms per s of IQ | This build, user + sys | Load average (1 min) |
| -------------------------------------- | ----------------------------------- | ---------------------- | -------------------- |
| 4 × 512 kHz, 300 kHz, 5 kHz, two pairs | 938 + 19, 976 + 22                  | 351 + 17, 360 + 18     | 15 to 10             |
| 1 × 512 kHz, 300 kHz, 12.8 kHz         | 89 + 5                              | 37 + 5                 | 12 to 9              |

Tried and not adopted, for the 1.024 Msps to 512 kHz channel, sum of stage minima in ns per input sample
(this build direct: 41.4 at 5 kHz, 19.5 at 12.8 kHz; load average about 7):

- **Decimate by 2 first, then a same-rate shaping filter.** 21 + 415 taps instead of 829: 31.4 at
  5 kHz, and 19.45 at 12.8 kHz, where production is, so nothing there. It changes the output and the
  planner.
- **Symmetric taps.** With one accumulator on AVX: 214 ns per dot against 98 for plain AVX with one
  accumulator, because of the reversed loads. It also changes the output. Several accumulators were
  not tried.
- **FFT overlap-save** (rustfft, one channel, before the output copy): 3.9 to 4.3 at 5 kHz and 3.2 to
  3.7 at 12.8 kHz, so 5 to 10 times cheaper. It only does integer decimation, and the wide stages at
  2.4 Msps are 5/6, 7/8 and 16/25. It would also put an FFT crate in the shipped binary, change the
  output, and hold outputs until a frame is complete, which breaks the per-block schedule (plan A12).
  Worth reopening only if several wide channels at 1.024 Msps become common.
- **No filter.** An output rate equal to the input already has no stage; below it, the anti-alias
  filter is needed.

**A wider request would cut dumpvdl2 further, and is not made here.** dumpvdl2 channelises for itself,
so its front filter only has to keep images out. At 1.024 Msps a transition of 106 kHz, the most
`bw/2 + tr <= out/2` allows, gives 41 taps. Measured response: 0.0056 dB ripple across ±150 kHz,
−5.1 dB at 200 kHz, −100 dB at 256 kHz, and −76.9 dB or better for anything folding back onto the
150 kHz edge. Cost: 0.025 to 0.011 core at 1.024 Msps, 0.053 to 0.041 at 2.4 Msps (375 kHz transition),
sum of stage minima. Signals between 150 and 256 kHz would reach dumpvdl2's input at unity gain; no
target sits there, and no real signal has been tried through it.

## IQ capture input (2026-12-28)

The stdin reader reuses 64 KiB buffers and passes only the bytes read to the
engine. The queue still holds 32 messages in arrival order, including control
lines. There is no wait to fill a short read. The ring still retains up to two
seconds of CU8, and a trailing odd byte waits for the next read.

In `native/wavekit-chan`, `cargo run --release --example iqcap_bench -- idle`
models the two threads with an in-memory source and the real ring. At 1.024 Msps
in 40,960-byte chunks, median CPU time fell from 0.758 to 0.296 ms per IQ
second across eight alternating pairs on macOS. This excludes pipe I/O and
capture DSP.

For each active capture, `wavekit-iqcap` converts and mixes CU8 directly into
the first filter's history. Each span ends at or before the next absolute
oscillator resync. At 1.024 Msps with a nonzero offset this removes 16.384 MB
of scratch writes per IQ second and the same amount of reads.

On x86-64, a synthetic 48 kHz capture with a 47,424 Hz passband and a
−102,214 Hz offset took 21.65 → 17.83 CPU ms per IQ second at 1.024 Msps
in 40,960-byte chunks. These are medians of eight alternating pairs for
capture DSP alone. All eight improved and every CF32 output bit matched.
At zero offset the medians were 16.65 and 16.59 ms. Idle ring upkeep,
file I/O and analysis are outside this measurement.

## Spectrum frame path (2026-11-01)

The spectrum worker runs about 1,172 frames/s at 2.4 Msps with FFT 2048 (19.8 blocks/s).
**Stages that run once per frame work in linear power.** A dB threshold that changes once
per block is converted to linear power once per block, frames are compared in linear power,
and peaks are kept linear and converted to dB at block end. Do not add a full-spectrum dB
pass per frame: `Math.log10` over 2,048 bins costs about 50 to 110 ms per second of IQ.

The short-burst path (`shortFrame` in `src/core/spectrum/pipeline.ts`) follows this rule.
`dbThresholdBracket` (`src/core/spectrum/fft.ts`) brackets each threshold in accumulator
units with a stated margin. A sum outside the bracket is decided by one comparison, and a sum
inside it (about 2e-4 relative wide at −100 dB) or a NaN is decided in dB, so detections are
identical to the dB path. Tests: pre-change event goldens on seeded scenes, a Detector
equivalence property, and a `Math.log10` call-count guard
(`tests/unit/core/spectrum/short-linear-threshold.test.ts`). `Tracker.frame` now reads linear power
too, so no stage converts a whole frame to dB; see [below](#frame-tracks-and-main-thread-reads-2026-11-06).

`scripts/profile-spectrum.ts`, 30 s of synthetic IQ (noise, CW, NFM, Mode-S-like pulses), on a
busy Mac. These rows are wall clock, taken before the tool read thread CPU. Compare before and after
in the same row, not absolute rates.

| Mode, wall ms per s of IQ         | Before | After | Load average |
| --------------------------------- | ------ | ----- | ------------ |
| `stages`, short path (self)       | 137.9  | 48.8  | 15.6 → 17.8  |
| `stages`, built-in `tracker` span | 313.3  | 173.3 | 15.6 → 17.8  |
| `stages`, worker total            | 846.4  | 644.7 | 15.6 → 17.8  |
| `bare`, `handle()` total          | 1113.2 | 634.0 | 52.6 → 56.8  |

A first build that sent `powerToDb` through the one-bin helper `binPowerDb` was slower in
`bare` mode (565 to 602 against 522 to 540, load 12 to 16): the bundled worker did not inline
that call, and the remaining frame dB pass doubled in cost. `powerToDb` keeps its inline loop.
The spectrum feed stays on without display clients: the scanner, occupancy, backfill and
status read every block summary.

### Frame path cost on thread CPU (2026-11-06)

Measured to judge moving the frame path out of JS; nothing here is built into the product.
`scripts/profile-spectrum.ts` now reads `process.threadCpuUsage()`, the same kind of figure the passive
guard reads through `worker.cpuUsage()`. `scripts/profile-frame-path-wasm.ts` runs the Rust path natively
and as wasm32 with SIMD on the same synthetic scene, alternated. Figures are core fraction per second of
IQ, f64 FFT, FFT 2048 at 2.4 Msps and 1024 at 1.024 Msps, overlap 0, on a Mac i5 with other work running.
SMT and cache sharing inflate thread CPU on a loaded host, so a quiet host reads lower.

| Measure                                     | 2.4 Msps      | Load     | 1.024 Msps    | Load     |
| ------------------------------------------- | ------------- | -------- | ------------- | -------- |
| JS `handle()` plus wire, whole worker path  | 0.346 - 0.376 | 14 to 19 | 0.142 - 0.156 | 20 to 28 |
| JS frame path share (self CPU, `stages`)    | 83 %          | 24 to 30 | 80 %          | 15 to 19 |
| Rust frame path, native                     | 0.044 - 0.053 | 15 to 35 | 0.020 - 0.021 | 21 to 27 |
| Rust frame path, wasm32 SIMD, with boundary | 0.089 - 0.095 | 15 to 28 | 0.040 - 0.042 | 21 to 27 |

The boundary is one call per chunk with the chunk copied into linear memory and flat block results
copied out: about 1.4 ms of CPU per second of IQ at 2.4 Msps. rustfft's wasm SIMD kernels need its
`wasm_simd` feature and `+simd128`: the FFT stage reads 0.029 core with them and 0.044 without. Rust power bins
differ from the JS ones by up to 0.011 dB over 2000 frames (0.0032 dB above -100 dB); the JS transform
stores Float32 at every stage, the likely cause. The native and wasm32 f64 builds agree within 1e-10 dB.

## Spectrum frame path in wasm (2026-11-07)

The spectrum worker runs its per-frame path in a wasm32 kernel, `native/wavekit-frame`, when the
artefact `dist/spectrum-frame.wasm` validates and instantiates; otherwise it runs the JS path. The
JS path stays the reference and the fallback. One info line per worker names the path and the reason.

**Scope.** One `fp_run` call per batch: the frames of an input chunk, cut where a block ends or a
block is discarded. Per frame the kernel converts and windows the raw IQ (U8, S16 or FLOAT32), runs
the FFT, the shifted power, the blanker's raw sum and rise test (or holds the frame as pending), the
block sum, the 5 ms short path with its bracketed threshold compare, and the per-track power sums of
`Tracker.frame`. Block stages, `ImpulseBlanker.endBlock`, the threshold brackets and the envelope
buckets stay JS and read the kernel's arrays through typed-array views of its memory. Framing, seams,
counter runs and hold-back stay in `FrameSource`, which copies each frame's bytes in raw mode.
Kernel execution makes no JS object per frame. `FrameSource` still hands the pipeline one small
frame record per frame, as on the JS path.

For CU8, the earliest possible 256-byte counter run starts at the held streak. `FrameSource`
checks backwards from that run's end (or the available tail). A broken increment rules out
every start before the break. The exact suffix survives the next push, and a confirmed run
still checks every following byte. No FFT, block summary or short-window decision is skipped.

Synthetic 1.024 Msps CU8 on a Mac i5, raw framing and staging only, median thread CPU ms
per second of IQ over seven alternating pairs of 12 s each. With 40,960-byte pushes the
cost went from 16.80 to 1.95. With 131,072-byte pushes it fell from 16.07 to 1.21. Both paths emitted
11,999 frames per run and held the last frame for the next byte. See
`scripts/bench/spectrum-framing.ts` for the workload.

**Equivalence is bit for bit.** The kernel takes every table JS computes (window, twiddles, bit
reversal, U8 lookup, rise factor, track floor) from JS, keeps the JS operand order in f64, stores
Float32 after each FFT stage as `fft.ts` does, and uses no fused multiply-add. SIMD lanes run the same
IEEE operations as scalar code. A short sum inside its bracket calls back into the JS `shortOnInDb`,
so even the `Math.log10` comparison is the JS one. `tests/unit/core/spectrum/frame-wasm-lockstep.ts`
feeds both paths the same inputs and compares the events and every piece of frame-path state after
each input (SameValue: NaN equal, −0 apart): noise, carriers with a QSO and a Morse ID, bursts at the
short threshold (U8 and FLOAT32), Mode S at 2.4 Msps, zeros, non-finite samples, clipping, S16,
50 % overlap, broadband impulses (blanked on offer and as pending frames), seams, gaps, a marker epoch
with its counter run, a new stream, 1-sample to 64 Ki chunks, batch cuts of 1 and 7 frames, a timer
epoch, and a carrier on a learned spur line with a voice across it. A one-ulp change to one window
coefficient fails it. Both linear goldens run on both paths, and the built worker matches the inline
JS host. Deterministic block decisions follow: detections, tracks, duty, `isDataBurst` and short-path
verdicts are the JS ones at every threshold, not only on these scenes.

Why not rustfft: its mixed-radix kernels round differently. The earlier 0.011 dB gap between Rust
and JS power bins is the Float32 storage of the JS transform: the same radix-2 code with Float64
storage differs from it by up to 5.3e-3 dB over 2000 frames of the profiler scene (1.3e-3 dB above
−100 dB; the Float32 input rounding alone 1.3e-3 dB), while f64 implementations agree to about
1e-10 dB. Reproducing that rounding exactly was preferred over bounding it, since a bound cannot
rule out flips at the thresholds.

**Memory is fixed.** The module imports a `WebAssembly.Memory` with `initial = maximum`, sized by
`frameKernelLayout` from the pipeline config; it cannot grow and nothing is allocated per chunk.
Bytes: 256 KiB reserved for the kernel's 64 KiB stack and static data, a 384-byte control block, then
ten f64 arrays of N plus two twiddle tables (12·8·N), cos/sin (8·N), window, re, im and bit reversal
(16·N), the 2 KiB U8 table, pending frames 8·N·P with P = frames per block, the short ring
8·N·max(1, F), three u8 arrays of N, staging (frame bytes · P), 8·P starts, P verdicts, 8·T track bins
and 8·P·T sums with T = maxTracks − 1, each region 16-byte aligned. At 2.4 Msps, FFT 2048, P 59,
F 6, T 511: 1 806 387 bytes of regions, 32 pages (2 MiB). A layout over 256 MiB runs JS. Pending
frames past P (only possible with sample indices replayed into one block) are a kernel error.

**Faults.** A trap or a kernel error never leaves the worker: the open block is discarded, the
short window restarts (as after a seam), and a fresh instance on the same memory takes over, at most
`FRAME_KERNEL_MAX_RESTARTS` (2) times; the next fault keeps the JS path for that worker. One warn
line for the first fault and one for the switch, fields `fault`, `restarts`, `path` only. When the
fault comes from finishing a block as the next block's first frame arrives, that frame was already
handed over raw; after the switch to JS it is converted then, so it runs on the JS path and only the
discarded block's frames are lost. The lockstep comparison covers faults at a batch cut, at a block
change after a counter run, at a seam, in an epoch's first block, at a held-back frame and with 50 %
overlap: the JS side drops the same frames and discards the same block, and both then match. A real trap
partway through a batch can leave the per-frame scratch sum (`frameAcc`) different from JS until the
next frame overwrites it; events, decisions and every state a decision reads still match (tested).

**Selection** (no config key): `WAVEKIT_SPECTRUM_FRAME_PATH=js` forces JS, `=wasm` logs a warning
when the kernel is unavailable, unset means auto; `WAVEKIT_SPECTRUM_FRAME_WASM` names another
artefact. Neither variable has a `__`, so the config loader ignores them.

**Build.** One artefact for amd64 and arm64. Locally, with Rust 1.98.1 and the
`wasm32-unknown-unknown` target: `native/wavekit-frame/build.sh` writes `dist/spectrum-frame.wasm`
next to `dist/spectrum-worker.js` (`pnpm run build` leaves it there). Without it, `pnpm run build`
and `make dev-local` run the JS path and log why. The Dockerfile's `frame-wasm` stage runs the same
script on the build platform and copies the file into `/app/dist`; a final-stage check refuses an
image whose kernels do not validate under its Node or whose source digests differ from the bundles'.

**Stale artefacts.** `build.sh` embeds a source digest (sha256 over the crate's `build.sh`,
`Cargo.toml`, `Cargo.lock` and `src/`, computed by `scripts/kernel-digest.mjs`) as the custom section
`wavekit.source-digest`, and `pnpm run build` bundles the digest of the sources as they are then. The
loader refuses an artefact whose digest is missing (`artefact older than its sources`) or differs
(`source digest differs`, naming both digests), and runs JS, so an old `dist/*.wasm` never runs after
the crate changed; rebuild the stale side: `build.sh` for the kernel, `pnpm run build` for the bundle. `pnpm run dev` recomputes the bundled digest when a crate file changes. The digest covers
the crate, not the JS reference: a JS frame-path or chain edit is caught by the equivalence tests,
not by the loader. Unbundled runs (vitest, tsx) skip the loader's check; the test harnesses check
the digest themselves. Other reasons the path line can give: the file or a configured path not found
(the configured path quoted as given, at most 160 characters), unreadable (the error code), does not
validate (with `no wasm SIMD on this host` only when a minimal SIMD module fails too), does not
compile, instantiate failed, ABI mismatch.

`scripts/profile-spectrum.ts`, `bare --wire`, synthetic scene, FFT 2048 at 2.4 Msps and 1024 at
1.024 Msps, overlap 0, thread CPU of `handle()` plus the worker's encode and postMessage copy, Mac i5,
runs alternated, load average at start of each run:

| Frame path, core fraction | 2.4 Msps      | Load     | 1.024 Msps    | Load     |
| ------------------------- | ------------- | -------- | ------------- | -------- |
| JS                        | 0.285 - 0.358 | 17 to 36 | 0.113 - 0.168 | 24 to 40 |
| wasm kernel               | 0.171 - 0.220 | 15 to 28 | 0.076 - 0.099 | 23 to 44 |

The kernel call itself takes 63 to 79 µs per 2048-point frame (0.074 to 0.093 core at 2.4 Msps,
load 15 to 55); the exact FFT is most of it. The rest of the worker (block stages, the counter scan,
the frame copy and the envelope replay) is unchanged JS. Two code-generation facts matter here:
LLVM scalarises `f32x4.demote_f64x2_zero` when it can see that only some result lanes are used (a
constant shuffle or a 64-bit lane store after it), so the FFT packs two demotes with a swizzle whose
index vector is read from memory; that took the kernel from about 107 to 71 µs per frame. V8 runs
the kernel optimised (`--no-liftoff` changes nothing).

```bash
native/wavekit-frame/build.sh                       # dist/spectrum-frame.wasm
node scripts/profile-spectrum-build.mjs
nice -n 10 node output/bench/profile-spectrum.mjs --mode bare --wire --seconds 20 --rate 2400000 --path js
nice -n 10 node output/bench/profile-spectrum.mjs --mode bare --wire --seconds 20 --rate 2400000 --path wasm
nice -n 10 node output/bench/profile-spectrum.mjs --mode bare --wire --seconds 20 --rate 1024000 --path js
nice -n 10 node output/bench/profile-spectrum.mjs --mode bare --wire --seconds 20 --rate 1024000 --path wasm
```

Live, the worker's line `spectrum frame path` says which path runs; `worker.cpuUsage()` (the passive
guard's figure) compares them with `WAVEKIT_SPECTRUM_FRAME_PATH=js` and unset. With `--mode stages`
or the pipeline's opt-in profile on the wasm path, the `fft` stage holds the whole kernel call and
`window` the raw framing, counter scan and staging; each span is charged to one stage, so the stages
sum to busy on both paths.

**Tests on the artefact.** The wasm halves of the frame-path tests skip without the artefact;
`WAVEKIT_REQUIRE_FRAME_WASM=1` makes a missing or stale kernel, or a missing `dist/spectrum-worker.js`,
fail instead. Build both first:

```bash
native/wavekit-frame/build.sh && pnpm run build
WAVEKIT_REQUIRE_FRAME_WASM=1 pnpm exec vitest run --maxWorkers=1 tests/unit/core/spectrum
```

## Wideband recorder NFM chain in wasm (2026-12-28)

The wideband analog recorder demodulates each recording on the main thread
(`WidebandAnalogRecorder.readSlice`, `WidebandNfmChain.process` per slice). `createWidebandNfmChain`
runs the same chain in a wasm32 kernel, `native/wavekit-nfm`, when the artefact
`dist/wideband-nfm.wasm` validates and instantiates; otherwise it builds the JS chain, which stays the
reference and the fallback. One info line per process (`wideband NFM chain path`) names the path and
the reason.

**Scope.** One `nfm_run` call per slice piece (at most `MAX_SLICE_SAMPLES` IQ pairs) runs every stage
of `wideband-nfm.ts`: the NCO mix and triangular sum-and-dump, the stage-2 and ±8 kHz channel FIRs,
the resampler to 48 kHz, the `FmAudioDemod` discriminator (de-emphasis, 127-tap low-pass, 6:1) and
the 300 Hz high- and low-pass biquads. JS copies the CU8 piece into the kernel's memory and copies the
pcm out (a new array per call, as the JS chain returns); `toneAudio()` is a view of the kernel's
memory, which the recorder copies as before.

**SIMD decimation.** At 1.024 and 2.4 Msps the first two factors are 7 × 3 and 10 × 5.
The mixer processes two complex samples per f32x4 vector. A small table holds rotations
relative to the start of each group of 7 or 10 IQ pairs. The mixer forms both triangular
sums in that frame, rotates them together and runs the first FIR in f32x4. Other factors use
the general f64x2 arithmetic. Constant input groups keep f64 precision through the first FIR
because cancellation in the stopband can otherwise look like FM. The channel FIR, resampler,
discriminator and biquads keep their original precision.

**Two hours of phase.** The oscillator advances an f64 anchor by an f64 group rotation.
The f32 values never feed back into phase. The counter wraps every 4,096 input pairs.
SIMD groups normalise the anchor at the end of the group crossing that boundary, at most
nine pairs later. This keeps the triangular sums and their carry in the same precision
across the boundary, preserving cancellation of a Nyquist interferer at zero offset.
Normalising leaves the angle intact.
For a near-unit complex product each component incurs two rounded multiplies
and one rounded addition. Allowing 16 × 2⁻⁵³ radians per input pair for building the group
rotation, applying it and periodic normalisation gives a conservative roundoff estimate below
0.00004 rad over 17.28 billion pairs (two hours at 2.4 Msps), relative to the supplied rotation.
Group, filter and normalisation counters wrap at their small integer periods.

**Splits and recovery.** An unfinished group has produced no FIR input yet. Its snapshot holds
the starting anchor and triangle carry, plus at most 18 CU8 bytes. The next call replays that
prefix with the new bytes, so each completed group follows the same arithmetic for any cut.
The control block also holds the sample-by-sample state up to the exact cut for JS recovery.
Before each call the host saves the control block and the delay lines. On a trap or error it
adopts that state in JS and reruns the failed piece once. Invalid state instead starts a fresh
JS chain with its normal filter settling time. After three faults new chains use JS.

**Equivalence tests.** The tests in `tests/unit/core/scanner/channel` require identical PCM
and tone for different splits of the wasm stream, including rollback at each partial group
around normalisation. They compare the JS fallback and a test-only model of the previous
f64 kernel with wasm on synthetic IQ. The limits are one LSB per PCM and tone sample and PCM
error power at least 80 dB below the audio. The tests compare voice latch frames, quieting,
onset trim, CTCSS blocks, DCS, speech and noise decisions. Recorder replays check sample
positions, gaps, retunes, late starts and a privacy veto overlapping the file by one sample.
These are fixture limits. The FM phase is ill-conditioned near zero signal magnitude.

The recorder checks short files for loud static at finish using existing frame statistics.
On a partial window, adding the level spread to the 10th percentile gives the 90th percentile.
The check and the pitch and burst checks on joined files add no sample pass.

**Memory is fixed per chain.** Each chain imports its own `WebAssembly.Memory` with
`initial = maximum`, sized by `nfmKernelLayout` from its factors and `MAX_SLICE_SAMPLES`; it cannot
grow and nothing is allocated per slice beyond the returned pcm. Bytes: 128 KiB reserved for the
64 KiB stack and static data, a 624-byte control block (ABI 2), the 2 KiB U8 table,
taps (8 bytes each), doubled delay lines (32 bytes per complex tap, 16 per discriminator tap), the
256 KiB CU8 piece (2 · `MAX_SLICE_SAMPLES`) and pcm and tone of
`floor((5 + ceil(MAX_SLICE_SAMPLES / (k · m)) + 2) / 6) + 1` frames each. Alongside it the chain keeps
the slice-start copy above and the JS chain's filter state (taps, delay lines, the discriminator's
history: about 3 KB). The JS chain's slice buffers (the 48 kHz buffer, 8 · (ceil(`MAX_SLICE_SAMPLES`
/ (k · m)) + 2) bytes, and the tone copy) are made on its first JS `process` only, so a wasm chain
holds none until it falls back. Per chain:

| Input rate (k, m)          | Wasm memory      | Slice-start copy | After a fallback: JS slice buffers |
| -------------------------- | ---------------- | ---------------- | ---------------------------------- |
| 48 to < 96 kHz (k · m = 1) | 8 pages, 512 KiB | 6 560 B          | 1 048 592 + up to 43 694 B         |
| 1.024 Msps (7, 3)          | 7 pages, 448 KiB | 7 200 B          | 49 952 + up to 2 084 B             |
| 2.4 Msps (10, 5)           | 7 pages, 448 KiB | 7 840 B          | 20 992 + up to 878 B               |

Two live sessions on the wasm path: about 1.07 MB at k · m = 1 and 0.94 MB at 1.024 or 2.4 Msps. A
chain that fell back holds its JS buffers instead (1.09 MB at k · m = 1), and its dropped kernel's
memory until a garbage collection frees it, so two fallen-back chains at k · m = 1 can briefly hold
about 3.2 MB. This module does not bound how many chains exist: the recorder's session lifecycle
does. Live sessions are at most the source's recording limit per source (`widebandRecordingLimit`:
2 to 6, above 2 only under a calm CPU reading with room for more, each one above the budget's
`widebandRecordingCap` slots keeping a probe's room free in the shared budget; ceiling
`MAX_ACTIVE_ANALOG_PER_SOURCE`, 6), so six chains on the wasm path
hold about 2.8 MB per source (3.2 MB at k · m = 1), and the audio sessions buffer before their
files are written is bounded at 6 × 960 KB = 5.76 MB per source (`WIDEBAND_MAX_BUFFERED_MS`, 60 s
of 8 kHz 16-bit audio each); a retune-ended session parked for its close keeps its chain (the session holds it) and at
most `WIDEBAND_MAX_PARKED` (4) are parked per recorder, the oldest discarded past it; a session
waiting in the recorder's turn queue or referenced by a pending store or writer callback keeps its
chain until that settles, which nothing here bounds. A chain is freed with its session (garbage
collected; nothing in this module holds it): a test makes and drops 1000 chains and finds none
retained after a GC.

**Selection** (no config key): `WAVEKIT_RECORDER_DSP=js` forces JS, `=wasm` logs a warning when the
kernel is unavailable, unset means auto; `WAVEKIT_RECORDER_DSP_WASM` names another artefact.

**Build.** One artefact for amd64 and arm64 (`no_std`, no crates.io dependency). Locally,
with Rust 1.98.1 and the `wasm32-unknown-unknown` target: `native/wavekit-nfm/build.sh` writes
`dist/wideband-nfm.wasm` next to `dist/index.js`. Without it, `pnpm run build` and `make dev-local`
run the JS chain and log why. The Dockerfile's `frame-wasm` stage builds it with the frame kernel and
copies it into `/app/dist`. The source digest covers all Rust sources including `mixer.rs`.
The native CI job checks the built wasm against the bundle's digest and checks the NFM export
list. A stale digest or a mismatched ABI selects JS.

**Tests on the artefact.** `tests/unit/core/scanner/channel` loads `dist/wideband-nfm.wasm` itself.
The recorder tests (`tests/unit/core/scanner`) take their chains from the process runtime, whose
default artefact under vitest is next to the module source, where nothing is built: they run the
JS chain unless `WAVEKIT_RECORDER_DSP_WASM` names the built artefact. `WAVEKIT_REQUIRE_NFM_WASM=1`
makes either set fail when its chains would be JS (missing, invalid or stale artefact, or the
variable unset for the recorder tests):

```bash
native/wavekit-nfm/build.sh
WAVEKIT_RECORDER_DSP_WASM=$PWD/dist/wideband-nfm.wasm WAVEKIT_REQUIRE_NFM_WASM=1 \
  pnpm exec vitest run --maxWorkers=1 tests/unit/core/scanner
```

**Measured design trial.** On an x86 GitHub runner, alternating the previous wasm kernel
and the SIMD prototype on the same synthetic source gave these median thread CPU times
in ms per IQ second. Sessions used different offsets. Each 12.5 ms piece included the
snapshot and IQ, PCM and tone copies.

| Input rate | Sessions | Previous wasm | SIMD prototype |
| ---------- | -------: | ------------: | -------------: |
| 1.024 Msps |        1 |           9.0 |            6.0 |
| 1.024 Msps |        2 |          19.0 |           13.0 |
| 1.024 Msps |        6 |          58.0 |           39.5 |
| 2.4 Msps   |        1 |          14.0 |            8.0 |
| 2.4 Msps   |        2 |          29.5 |           16.0 |
| 2.4 Msps   |        6 |          91.0 |           50.0 |

The measured PCM differences were 108 dB below voice, 105 dB below weak voice (5 dB CNR)
and 113 dB below noise. These figures predate the partial-group replay and constant-input
guard. The live recorder also spends CPU on ring reads, judgement and writing. Its CPU
reservation is unchanged. The opt-in bench below measures the built kernel and JS with
25 ms pieces at one, two and six sessions.

```bash
native/wavekit-nfm/build.sh                       # dist/wideband-nfm.wasm
WAVEKIT_NFM_BENCH=1 nice -n 10 pnpm exec vitest run --maxWorkers=1 \
  tests/unit/core/scanner/channel/wideband-nfm-wasm-bench.test.ts
WAVEKIT_NFM_EVIDENCE=1 pnpm exec vitest run --maxWorkers=1 \
  tests/unit/core/scanner/channel/wideband-nfm-wasm-equivalence.test.ts
```

## Frame tracks and main-thread reads (2026-11-06)

**`Tracker.frame` sums linear power.** It used to read a per-frame dB array and take `10 ** (dB/10)`
per open-track bin, so one pass of `Math.log10` over 2,048 bins ran on every frame while any track
was open. Logs per block with an open track went from at least 50·N to at most 4·N (guarded in
`short-linear-threshold.test.ts`). NaN, zero and sums under the −200 dB floor still read the floor.

This one is not byte-identical. The old path rounded each bin through a Float32 dB value, up to half
an ulp at |dB| < 256: 7.63e-6 dB, 1.76e-6 relative in power. That bound on the envelope sum is a
property test. On seeded scenes only `acf30` and `acf60` changed: every other event field stays
byte-identical (`pipeline-frame-linear-golden.test.ts`, recorded from the dB path), and the two moved
by at most about 2e-6 on noisy scenes (`ACF_BOUND`; 1.08e-6 for a 50 dB carrier in that test). A
TDMA-like envelope moved them by about 3e-8, far from mattering at the classifier's −0.5 and 0.5. A
quantised noiseless cu8 tone moved them by 6.6e-4. On a noiseless float tone the envelope is flat to
rounding and the ACF of that rounding is numeric noise on either path (it moved by up to 0.45, without
crossing the TDMA rule in that scene).

Those scenes do not cover a comparison landing exactly on its boundary, which can resolve differently
because per-bin power differs from the old round trip by up to that 1.76e-6. The duty rule's
`p95 <= 4 * p5` is the one found: a track alternating exactly 0.01 and 0.04 per bin read duty 0.5 on
the old path and reads 1 now, which flips `isDataBurst` in the scanner's replay plan. The tolerance is
relative: a ratio r with |r / 4 − 1| > 3.64e-6, which is |r − 4| > 1.456e-5, gives the same duty and
the same `isDataBurst` on both paths at any per-bin power from the −200 dB floor up
(`tracker-duty-boundary.test.ts`, on the real `Tracker` and as a property). Both levels can move by
1.757e-6, 3.513e-6 in the ratio, and each path's Float32 envelope adds 1.19e-7. Inside the tolerance
the paths may part, and more readily at low power, because half a Float32 ulp is a fixed step in dB
that doubles with each binade of |dB|: it is 7.63e-6 dB for |dB| from 128 to 256 and 8 times less at
−20 dB. So 4.000005, 1.25e-6 relative, agrees at 0.01 per bin and parts at 1e-15, duty 0.5 now and 1
on the old path.

**Main thread.**

- `BandPlanService.view()` and `resolved()` return one deep-frozen snapshot per store state instead
  of a `structuredClone` per call. A mutation attempt throws. The key: a commit replaces the state
  object; an unavailable or closed store is its own key; everything else is fixed at construction.
- The channel lookup keeps its answer per frozen snapshot, plan objects, window and protocols (at
  most 256, then it starts over). An unfrozen view is never remembered.
- `createDecodeEnvelope` and `withPresentation` use structural guards. A guard returns what the
  schema would, members in schema order, or passes the input to Zod, so accessors, Proxies, unknown
  members and `-0` still take the schema path. Tested byte for byte against the schema path
  (`envelope-guard.test.ts`).
- The per-block worker messages (`events`, `buffer`) use a structural guard; every other message and
  every malformed one goes to `WorkerToMainSchema`.
- The ambient probe's per-line eligibility check reads `DecoderManager.probeEligibility` instead of
  a whole `getStatus`.

A placement pass is not skipped when its inputs look unchanged. They include the activity clock,
probation, every decoder's lifecycle, suspension and mode, source caps, the VFO and tuned holds, and
the pass also has its own effects. What is left costs 4.5 % of busy, 1.6 % of a core here. A pass
reuses only work whose inputs cannot have changed:

- One planner grouping per pass: `activityPlanQueries` returns the activity queries with the
  grouping they came from, and the manager passes that grouping in the same pass's planner input
  (`grouping`). The planner plans from it only when that input is the one it was grouped for with
  nothing but the activity snapshots and confirmed challengers replaced (every other member the same
  value), and groups afresh otherwise; nothing is kept between calls. The band-plan range lookup
  reaches the planner through the enablement options, so both calls see it. Property tests hold the
  queries and the plan, with and without a supplied grouping, to a frozen copy of the planner from
  before the grouping split.
- One band resolution per decoder per synchronous section, dropped at every `await`.
- Placement options are passed to a decoder only when they differ, member by member, from a copy of
  the last ones a pass passed it, with no other options update in between; every `onOptionsUpdated`
  only re-parses.
- Well-formed observed centres skip the schema behind a structural guard, as above.
- Placement-key indexes per section instead of a scan over every decoder per placement.
- Source evaluation requests other than caps changes join a pending drain instead of re-arming the
  300 ms caps debounce, so a stream of them no longer postpones it. A burst of them spanning
  N x 300 ms now gives about N evaluations, each reading the state when it runs, where it gave one
  after the burst.
- While placement passes run, a source whose due efficiency set is unchanged is queued again
  1,700 ms after its last evaluation began, so it costs at most one evaluation per
  `EFFICIENCY_SAMPLE_MS` and a due refusal is asked again within one sample. Without passes only the
  sampling timer asks, at the next sample and behind the debounce: within one sample plus 300 ms, as
  before. Both bounds are to the point where the evaluation is queued for the serial caps worker:
  evaluations of other sources queued ahead of it run first. Caps changes under 300 ms apart (a
  sweep's hops) still re-arm the one debounce the manager has, so they hold every source's
  evaluation, a due refusal's included, until they stop, as before.

Counted and pinned in `manager-pass-cost.test.ts` and `manager-efficiency-revive.test.ts`.

**The passive guard judges CPU time.** `eluSample()` now reports the worker's event-loop counters
with `active` reduced to the thread's CPU time (`WorkerCostMeter`), because ELU counts a thread
preempted mid-frame as busy. Where Node has no `worker.cpuUsage()` (it came with 24.6.0), it reports
plain ELU and logs that once per worker. After 10
ticks without an answer, whether the requests hang or reject, `active` advances by ELU's advance per
tick instead, logged once as well. Those 10 ticks keep the last CPU figure and read as idle, so a worker that never answers
again at 90 % ELU reads about 75 % in the window they fall in and 90 % after it. An answer is a
cumulative figure, so it credits all the CPU time since the previous one, less what ELU already
credited for those ticks; neither counter moves back. When ELU credited more than the CPU time, the
excess stays, because paying it back would hold `active` still and hide a later overrun. With each
tick's CPU time at most its ELU, for any pattern of answers, rejections and hangs: `active` never
exceeds ELU's and is at most 10 ticks of CPU time below the CPU time. Over a window its advance is at
least the window's CPU time less those 10 ticks, and at most the window's ELU plus 10 ticks. These
bounds assume an answer's counter is read when it arrives: an answer delivered late with an older
counter adds its age to the shortfall until the next answer, which credits it in full. It reads
above CPU time only by what ELU credited, which takes 10 ticks in a row without an answer: on a
preempted worker at 90 % ELU and 10 % CPU, one answer in 12 ticks reads 15 %, and one in 30 reads about
60 %, so the guard can disable passive there. The limit is unchanged. A shared engine disabled with a
baseline showing the cost is passive's own no longer comes back after one cheap window without passive; it
waits for the next trial, which restores the 61 s per 900 s bound.

Offline, `scripts/profile-spectrum.ts`, 30 s of synthetic IQ at 2.4 Msps, head and this build
alternated. The `stages` and `handle()` figures are wall clock around the work and swing widely on a
loaded host: `bare` ranged over 350 to 817 ms/s at head and 263 to 869 here. So the `bare` row is
process CPU (user + system) of the whole 30 s run, which includes the same IQ synthesis in both.

| Measure                                        | Head                       | This build                 | Load average (1 min) |
| ---------------------------------------------- | -------------------------- | -------------------------- | -------------------- |
| `bare`, process CPU s, four pairs              | 33.37, 29.17, 23.31, 22.12 | 30.38, 24.37, 19.90, 19.30 | 11 to 38             |
| `stages`, per-frame dB span, ms per s of IQ    | 90.6, 115.6                | 0, 0                       | 10 to 13             |
| `stages`, `Tracker.frame` self, ms per s of IQ | 41.6, 59.5                 | 29.5, 48.8                 | 10 to 13             |
| `stages`, `handle()` total, ms per s of IQ     | 493.7, 656.8               | 438.7, 588.3               | 10 to 13             |

The four pairs save 2.8 to 4.8 s of CPU per 30 s of IQ, 95 to 160 ms per second of IQ, 10 to 16 % of
the run.

Scratch core (`scripts/profile-spectrum-main.ts --load`, stubs, 45 s after 15 s of warm-up, 2.4 Msps,
one web-like client), head against this build, load average 8 to 13. Function shares are of the main
thread's busy time.

| Main thread                  | Head  | This build |
| ---------------------------- | ----- | ---------- |
| `structuredClone`, inclusive | 4.9 % | 0.4 %      |
| Zod `safeParse`, inclusive   | 5.5 % | 1.8 %      |
| `reconcilePlacementsPass`    | 7.8 % | 4.5 %      |
| ELU, this pair               | 28.5  | 32.8       |
| Process CPU, % of a core     | 80.3  | 77.8       |
| Event-loop delay p99, ms     | 3.84  | 4.13       |

The function shares are stable across runs. The ELU, process CPU and delay rows are not: an earlier
pair at load 10 to 13, with only `Tracker.frame` changed on the "before" side, read ELU 41.6 and
23.3, process CPU 96.1 and 72.2, p99 7.28 and 2.70 ms. Two pairs do not settle those three, and
neither ELU nor delay is claimed as a gain here.

## Activity reads (2026-11-01)

Every Activity read (search, detail, facets, trails, band map, timeline) runs on one
reader worker, one at a time. Budget: **250 ms** for search, detail and facets, **1 s**
for trails, band map and timeline, on a store at its row cap (250,000 rows). A read that
cannot meet that on a cap-size store needs an index or a bounded walk, not a longer
deadline. Measure with `scripts/longevity/activity-queries.ts` (plans and timings on a
store copy) and `scripts/longevity/facets-index.ts` (a synthetic cap-size store).

- **The deadline covers the read only.** It starts after admission and after the reader
  is ready (`perform` in `src/core/activity/query/service.ts`), so time in the queue
  never counts against it (tested with fake timers in
  `tests/unit/core/activity/query/deadline.test.ts`). The queue has its own bounds:
  8 waiting reads, 4 per caller, a refusal past them (429 `ACTIVITY_QUERY_BUSY`), so a
  read waits at most 8 turns of at most 1 s each.
- **A blocked main thread does not time out a fast read.** The deadline timer runs on
  the main thread and the reader's reply arrives in the event loop's poll phase, after
  timers. When the main thread was blocked past the deadline inside an I/O callback (for
  example a burst of decoder output parsed in one socket read), the next turn ran the
  timer first, threw the waiting reply away and killed the reader. An expired deadline
  now grants one more loop turn (`setImmediate`, which runs after poll) before it fails
  the read (`src/core/activity/query/deadline.ts`). `scripts/longevity/reader-stall.ts
--phase poll` (a 400 ms stall in a Unix-socket `data` callback, four searches in
  flight, Mac at load average 83 to 91): before, one search of the four failed with
  `ActivityQueryTimeoutError` in each of 2 runs; after, 0 of 2. A stall inside a timer
  callback (`--phase timers`, the round-1 repro) never failed, because the reply is read
  in that turn's poll phase. Several such stalls in a row while a decoder resumes, each
  failing the read it overlaps and restarting the reader, can explain a cluster of
  timeouts at one moment (inferred from the code and this repro, not caught live); a
  slow facets read on a full store is the other source.
- **Facets count in SQLite over a covering index.** The facets read takes the newest
  50,000 matching rows. It used to fetch each one into JavaScript. Now one statement
  groups and counts them, and only the distinct values come back. The
  `activity_facets` index (`seq, category, protocol, decoder_id, source_id, kind,
produced_at_ms`) lets that scan read index entries instead of row pages, with or
  without a time range. A new store gets the index with its schema. An existing store
  builds it on the writer thread after the retention seed, so the open is not delayed.
  Until it exists, reads use the row scan and are still correct.

Measured on a Mac, a synthetic store of 250,000 rows (376 MiB, about 1.5 KB a row on
disk, like live), median of five reads through `runRead` on a fresh read-only connection as
the reader worker opens one, wall / process CPU ms. The quiet run was at load average 16
to 18. The busy run, at 150 to 200 from other work, shows how far the same reads stretch.

| Facets read                 | No index, old code | No index, new code | Index, old code | Index, new code |
| --------------------------- | ------------------ | ------------------ | --------------- | --------------- |
| `category` (the web), quiet | 123 / 114          | 77 / 70            | 64 / 56         | 36 / 33         |
| five dimensions, quiet      | 258 / 220          | 196 / 173          | 129 / 125       | 158 / 134       |
| `category` (the web), busy  | 329 / 163          | 165 / 98           | 202 / 70        | 126 / 40        |
| five dimensions, busy       | 900 / 259          | 593 / 227          | 442 / 166       | 560 / 168       |

The web app's one-dimension count went from 123 ms to 36 ms on a quiet host. Five
dimensions gain from the index but not from counting in SQLite: grouping 50,000 rows by
five columns costs about as much as fetching them, and per-dimension grouping and
array-mode fetches measured no better. With the index, five dimensions were 9 to 11 ms on a
120,000-row live copy in the sqlite3 CLI, which does not build JavaScript
objects.

The index build (`ensureFacetsIndex`) took 1.1 s at load average 17, 2.7 s at 68, and
1.3, 1.6 and 6.4 s at 164 to 179. It adds 15.3 MiB (about 64 B a row, 4 % of the file) and
writes about as much to the WAL, under the 16 MiB passive checkpoint threshold. Writes
queue behind it once, as they do behind the retention seed (write timeout 30 s). The
reader, the startup path and the open reply do not wait. Plans checked after the build
(`facets-index.ts`): searches keep the rowid or their equality index, the writer's
row count and retention reads keep `activity_received`, `activity_decoder` and
`activity_kind`, and the timeline and band map walks keep `activity_produced`.

**Recording links** (`src/core/activity/storage/links.ts`). Nothing new is indexed: a link is one
`recordingId` row in `activity_refs`, whose key (`ref_type, ref_value, seq`) serves every link
read. `hasRecording` reads `seq IN (SELECT seq FROM activity_refs WHERE ref_type =
'recordingId')` (the list of linked rows, then the rowid), and a recording's rows (`refs` of type
`recordingId`) read the key directly instead of probing every newer row: on a 250 000-row
synthetic store with 7 300 links (`scripts/longevity/recording-links.ts`, load 6) the newest page
reads in 3.8 ms, `hasRecording` true in 5.8 ms and false in 6.1 ms, one recording's rows in 2.1 ms
(280 ms with the per-row probe, for a key that matched nothing). The other ref types keep the
per-row probe (a job's id matches most rows, where it stops early).

Stores written before links are backfilled once, on the writer thread after the open: 500 voice
rows per transaction (read through `activity_category`), resumed from
`store_meta.recordingLinkBackfill`. Each next chunk is queued from `setImmediate`, after the
writes that arrived meanwhile, so a write waits for at most one chunk (queued from the chunk's
own continuation, every chunk ran before any write: a reception waited 3 s). It stops at the newest
row stored before the open: later rows came through the live path. On that store (14 700 voice
rows, half of them linked) with a decoder admitting 50 receptions a second at the row cap, the
backfill runs 30 chunks in 17 to 18 s in the background. A chunk alone takes 18 ms (median, at
most 89 ms); beside the writes and the cap's prunes, at most 82 ms at load 5 and 200 to 250 ms at
load 8. The main thread's event-loop delay peaked at 23 to 47 ms, as without the backfill (26 to
35 ms over the same window). Admit-to-commit took at most 1.54 s at load 5 (0.88 s median; 1.42
s and 0.77 s without the backfill) and 1.8 to 1.96 s at load 8 (0.9 s median; 1.38 s and 0.77 s
without it): most of it is the open's retention seed and the cap's prune, and the backfill adds
at most about one chunk. Then the writer sends the parent the full link set (at most 50 000, the
catalogue bound), about 100 bytes each.

The web app's chip counts (`liveCountsDelayMs` in
`web/src/features/activity/controller.ts`) follow live rows every 4 s while a count
takes under 80 ms. A slower count stretches the interval to 50 times its duration, so
counting uses at most 2 % of the reader. Each failed count doubles the 4 s floor, and
the interval never exceeds 60 s. A server-side cache was not added: the page recounts
only after new rows commit, so a cache keyed by the snapshot would almost never hit.

## Main-thread budget harness

The core's main thread runs at its limit in production. This harness is the measurement later
main-thread work is judged by. Its primary figure is CPU time, which stays meaningful on a
loaded host. It also counts work exactly, and it says when its timing figures (ELU, event-loop
delay, long tasks) can be trusted. It is never a CI gate.

Tier A runs a scratch core on the host:

```bash
pnpm run build && node scripts/bench/budget-build.mjs
nice -n 10 node output/bench/main-thread-budget.mjs --label base
nice -n 10 node output/bench/main-thread-budget.mjs --label after --core /path/to/other/dist/index.js
node output/bench/budget-compare.mjs BASE_OUT/manifest.json AFTER_OUT/manifest.json
```

Options: `--rate 1024000|2400000` (default 1024000), `--seconds` (measured window, default 60),
`--warmup` (default 20), `--clients 0|1|2` (default 1), `--passive on|off`, `--profile`,
`--counts`, `--label`, `--out DIR` (default a new tmp dir, printed), `--keep` (keep the work
dir with the config, state and scene IQ) and `--core PATH`. With `--core`, a bundle built from
another commit runs under the same harness, with the `access-command.js` next to it. The
window is a whole number of 20 s scene periods, so every run covers the same scene phases: any
other `--seconds` is rounded up to the next multiple, said on stderr, and the manifest keeps the
requested value as `windowSecondsRequested`. `--reassemble DIR` rebuilds a manifest from the
files of an earlier run.

The scene is seeded synthetic CU8 built from the scanner-quality generators
(`scripts/bench/scanner-quality/scene.ts`). It holds two NFM voice transmissions with CTCSS in
overs, a 4FSK-like burst train and an unmodulated carrier over a noise floor. It loops every
20 s. `budget-fake-rtltcp.mjs` serves it on an ephemeral 127.0.0.1 port, paced on a monotonic
schedule. The scratch core runs with spectrum, the passive scanner with its recorder, live demod
through the csdr rate stub, the activity store and catalogue decoders. The decoders run through
stand-in executables on a tmp PATH, which read and discard stdin. The real `wavekit-chan` runs
only when `WAVEKIT_CHAN_BIN` names a file. Without it, catalogue decoders are placed but stay
suspended (`channelizer-unavailable`), so no decoder process runs. The passive guard's limit is
raised to 1 so a loaded host cannot turn passive off mid-run. Web-like clients are
`budget-ws-client.mjs` processes: the events socket plus a spectrum socket at 25 Hz.

**Loopback only.** In legacy access mode the live-demod and digital-voice HTTP audio listeners
bind every interface, so the tier A core runs in protected access mode (`local-http`, bind hosts
127.0.0.1) with throwaway access state in its work dir, as `scripts/dev-protected.mjs` does.
The clients and the API reads use the scratch machine credential. In protected mode the raw
audio TCP port and the tuner relay do not run (`audio.host` is 127.0.0.1 anyway). After
start-up, on macOS and Linux with `lsof`, the harness lists the core's TCP listeners by its PID
and aborts the run if any is not on 127.0.0.1 or `[::1]`. `composition.listenersChecked` says
whether that check ran. The harness tools refuse any other target: the fake binds only
127.0.0.1 and refuses the shared ports, and `budget-ws-client.mjs` and the profile collector
connect only to 127.0.0.1, `[::1]` or localhost and refuse ports 1234, 4713, 5555, 5556, 8080,
8081, 8082, 9000, 15555, 15556 and 18080. They allow 5173, because the production config binds
its API there inside the isolated tier B container. Tier A, on the host, never binds or connects
to 5173.

**Starvation runs.** These measure the core while other work takes the host's CPU:

```bash
node output/bench/main-thread-budget.mjs --label hog --rate 2400000 --hog auto --core-nice 0
node output/bench/main-thread-budget.mjs --label late-bg --rate 2400000 --core-qos-late background
```

`--hog N|auto` starts N busy-loop children (`auto` is the number of host CPUs) after the warm-up
and `--hog-settle` seconds (default 10) before the window, and stops them by their recorded PIDs
at the window's end and on every exit path. Each hog also ends itself when its parent changes or
its lifetime cap (settle + window + 30 s) runs out, so a harness killed by SIGKILL leaves none
behind. With `--hog` the window must be at most 120 s. `--hog-log FILE` appends one line per hog
window with its UTC start and stop. `--core-nice K` sets the core's nice relative to the harness
(default 10). `--core-qos utility|background` starts the core under macOS `taskpolicy`;
`--core-qos-late background|utility` starts it at the default QoS and lowers it only for the
window (`utility` sets throughput and latency tiers only, which `ps` cannot confirm), which is closer to a core that starts normally and later loses the CPU (for instance a
VM whose vCPUs lose to host load). `--auto 0|1` adds a `/auto` listener client (default 1).

The manifest's `starvation` section holds the hog PIDs (started, stopped, exited early), the
effective nice and QoS with their `ps` priority readback, load averages at both window edges,
ELU, event-loop delay p50/p99/p99.9/max, the 10 longest stalls with UTC times, and per-stage
sample accounting in pipeline order: fake schedule (signal the fake had to skip because the
core stopped reading, with its backlog at each edge reported apart; it can include up to 2 s of lag built before the window, and a source reconnect in the window makes it unknown), source socket, source
manager, fanout branches, channel outputs, decoder stdin (the stand-ins count it), the `/auto`
route and its client. A stage whose counter is missing at either edge, reset (it went down) or
closed in the window reads as unknown, never as no loss, and the summary names the first stage
that lost samples and the unknown stages before it. `STAGE_GAPS` in `budget-manifest.ts` lists
the stages the core has no counter for. `budget-compare.mjs` prints the starvation table even
when a run is not timing-valid. A run on a loaded host is never timing-valid, so read its loss
and stall figures together with its load averages.

Tier B, `scripts/bench/main-thread-budget-image.sh`, measures an image with recorded IQ. It runs
in a scratch container (`--network none`, `--cpus=1.5`, a name matching
`^wk-scratch-[A-Za-z0-9_.-]+$`), and the fake source and clients run inside the container. The
script header lists its environment variables. The container is made with `docker create`, its
ID is kept in `container.id`, and cleanup removes it by that ID. The script exits non-zero if a
container of its name is still present afterwards, and INT or TERM run the cleanup at once.
Values reach commands inside the container only as `docker exec -e` variables. The core's
inspector is not opened at start: a SIGUSR1 opens it just before a profile or counts collector
starts. No signal goes to a core whose preload did not activate (no `preload/preload.json`).
The script ends with `--finish-image`, which writes the same manifest with `tier: "B"`. A tier A
manifest is never compared with a tier B one.

**Overlay.** `BUDGET_DIST_OVERLAY` names a directory. Every regular file directly inside it is
bind-mounted read-only over `/app/dist/<name>` (names must match `^[A-Za-z0-9._-]+$`), so a
JavaScript-only change runs in the base image without an image build. `overlay.json` lists each
file with its sha256, and the manifest keeps the list as `core.overlay`. When the overlay holds
`index.js`, that file, copied from the overlay directory on the host, is the bundle the manifest
hashes (`core.sha256`) and maps profile frames against.

**Core switches.** `BUDGET_CORE_ENV` passes space-separated `NAME=value` settings to the core,
so two runs of one bundle can differ by a single switch (`WAVEKIT_CHANNEL_INPUT=direct`). Each
entry must match `^WAVEKIT_[A-Z0-9_]+=[A-Za-z0-9_.-]*$`; the config, access, source, API and
relay settings are refused. The run keeps the list in `core-env.txt`.

**What is measured.** `scripts/bench/budget-preload.mjs` is loaded into the core with
`--import`. It stays inert in any other node process. A SIGUSR2 opens a window and a second
SIGUSR2 closes it. The fake and the clients write marks at the same edges; in tier B one
`docker exec` sends all the marks of an edge, the core first. Per window:

- `mainCpuMsPerIqSecond`, the primary figure: main-thread CPU (`process.threadCpuUsage()`) in
  ms, divided by the seconds of IQ the core received in the window. Those are the bytes the
  preload counted on the source socket over 2 bytes per sample times the rate. The fake's own
  count between its marks is kept as `iqSecondsFake`, with the relative difference as
  `iqSecondsDisagreement`. `processCpuMsPerIqSecond` is the same for the whole process.
- Workers: on Node 24 an `--import` preload also runs in every worker started from a file, so
  each worker reports its own `threadCpuUsage` with its name (`results.workers`). On Linux,
  every thread's utime and stime also come from `/proc/self/task` (`results.threads`, null on
  other platforms). Children (csdr stand-ins, decoders, the channelizer) are found by PID,
  walking down from the core's PID: in tier A with `ps`, the start snapshot taken just before
  the window opens, and in tier B from `/proc/<pid>/stat` inside the container (10 ms ticks,
  `budget-preload.mjs procstat`).
- Counts: socket write calls and bytes by handle kind (`pipe` is child stdio and Unix sockets),
  `structuredClone` calls, IQ source chunks, GC count and ms by kind, and context switches (whole
  process). Those are per second of window. Each client reports its messages and bytes per
  second. `results.sourceSkippedSeconds` is the signal time the fake skipped between its marks
  because the core fell more than 2 s behind.
- ELU, event-loop delay (p50, p99, max from one 1 ms resolution histogram over the window), and
  on Linux the main thread's run-queue wait from `/proc/thread-self/schedstat`. One line every
  10 s, `ticks-0.jsonl`, shows a starved stretch; its delay figures come from a second histogram
  at 10 ms resolution. The delay figures include the monitor's own resolution (an idle loop
  reads about 1 ms in the window and about 10 ms in a tick), and each monitor is a timer on the
  measured thread: together they add about 1,100 timer wake-ups per second while a window is
  open.
- `--profile`: a 1 ms V8 CPU profile of the main thread over the inspector for the same window.
  Every sample's self time goes to one bucket: the first rule, in a fixed order, that matches
  any frame on its stack (ids A1 to K, then Z, in `budget-profile.ts`). The share of native
  socket writes inside each bucket is reported too, along with long tasks: runs of non-idle
  samples of at least 50 ms. The sampler adds a little main-thread CPU, so the manifest records
  `profiledTimingWindow`. Frames in the bundle are matched to the profile's URL by the real path
  of `--core`. A profile without any `(idle)` time gives no buckets and no long tasks (null,
  with a warning) rather than reading as fully busy. The zod (H) and ws (B3) rules match only
  modules loaded from `node_modules` at run time: the production bundle keeps packages external,
  so their frames carry a `node_modules/` URL rather than a bundle marker.
- `--counts`: a second window after the first, with V8 precise coverage call counts for a fixed
  list of functions, each matched by name and owning module (the bundle's `// src/...` markers).
  Coverage perturbs timing, so this window gives only calls per second (`perturbed: true`). A
  listed function missing from the coverage is `null`, not 0, because V8 leaves out a function
  not called since the reset. The collector writes its profile or coverage file under a
  temporary name and renames it when complete.

`coverage` in the manifest says whether each work class happened in the window: source chunks,
spectrum blocks, track events, recorder sessions started, placement passes, running decoders and
messages per client. Each class names where its count comes from: an exact count, or a proxy
such as spectrum frames to the clients when `--counts` is off. A class at zero is listed in
`coverage.missing`, and one that could not be counted in `coverage.unknown`. The run is still
written.

**Warnings.** `warnings` lists what to read before trusting the figures, without changing
timing validity: IQ seconds that disagree with the fake's by more than 1 %, a non-zero
`sourceSkippedSeconds`, a profile without idle time, a missing profile, or IQ seconds taken
from the fake because the core had no byte count.

**When timing is valid.** `timingValid` is true only when the p95 of the 1-min load average,
sampled every 10 s, is below 30. On top of that, either the main thread's run-queue wait share
must have a p95 below 0.05, or, without a run-queue figure (macOS), the load p95 must be below 8,
the logical CPU count of the reference host. In tier B the outer host's load, sampled with
`uptime` every 10 s while the container runs, must also have a p95 below 30, and a missing or
malformed outer sample set makes the run invalid. Each failed condition is listed in
`timingInvalidReasons`, and missing or malformed inputs make the run invalid. `budget-compare`
always compares the CPU and count figures, with GC count and ms per window second. It compares
ELU, loop delay and long tasks (count and total ms per window second) only when both manifests
are timing-valid, and otherwise prints which one is not, and why. It refuses (exit 2) manifests
whose scene, rate, tier or composition differ, whose windows differ in length by more than 2 %,
or whose `coverage.missing` or `coverage.unknown` differ. With `--allow-coverage-diff` it
compares those anyway and prints a note naming the classes.

On the development Mac at a load average of 57 to 79 (timing not valid), 1.024 Msps, one client
and no channelizer, two short smoke runs read 242 and 269 ms of main-thread CPU per IQ second.
The spectrum worker read 165 to 168 ms. The wasm NFM chain of the recorder (A1) was 42 % of the
main thread's profiled busy time. Those two runs only show that the harness works. They are not
a baseline.

## IQ intake through the hub (2026-11-22)

`WAVEKIT_SOURCE_INTAKE=hub` (opt-in, see `docs/ARCHITECTURE.md` "Source intake") moves the
`rtl_tcp` socket read off the core's main thread into `wavekit-iqhub`, which reads into a 12 s
ring on its own thread. The core reads a front sink over a Unix socket; a front more than 6 s
behind skips whole frames (`sink-gap`, logged by the supervisor and emitted as `intake-gap`), so
the loss moves from the sender, where it is silent, to the hub, where it is counted.

The ring, the lag bound and the upstream `SO_RCVBUF` request are sized once per dial for the
source's highest supported rate, 3.2 Msps (or the dial's own rate if higher), not the rate it
was dialled at: another writer (a `0x02` through the tuner relay) can raise the rate without a
redial, and every bound must still hold. At 3.2 Msps (6.4 MB/s) the ring is 12 s x 6.4 MB/s =
76.8 MB, the lag bound 6 s x 6.4 MB/s = 38.4 MB, and the `SO_RCVBUF` request
ceil(2 x 1.2 s x 6.4 MB/s / 1 MiB) = 15 MiB, clamped by the kernel's own limit. At a lower rate
the same bytes last longer (the 6 s lag is 8 s at 2.4 Msps); a dial above 3.2 Msps reconfigures
the hub for its own rate.

The budget harness measures it with `--source-intake socket|hub` (and `--iqhub-bin PATH`): hub
mode sets the core's `WAVEKIT_SOURCE_INTAKE`, `WAVEKIT_IQHUB_BIN` and
`WAVEKIT_IQHUB_STATS_DIR=<out>/hub-stats`, and the manifest adds two stages after
`fake-schedule`: `hub-upstream` (the fake's bytes against what the hub read; TCP does not drop)
and `hub-node` (the hub's stream against what its front delivered plus its counted skips; lost is
the skips). Its `starvation.intake` section holds the gap list from the core log, the hub's pid
and `ps -o pri=` before, during and after a late QoS (a pid change is flagged), its CPU per IQ
second it read and its RSS. After the window an exact end-of-run check sends the fake its
stop-and-end signal and compares three independent counts: the fake's `bytesWritten` (U),
the core's `bytesReceived` (N), and the hub's final front counts (gaps G, discarded tail D,
abandoned K = sinkBytes − N): `U = N + G + D + K` with D = K = 0 (socket mode: U = N).
`bytesWritten` is what the fake's kernel accepted, so it is the bytes delivered only when the
client closed gracefully (no socket error, no forced destroy after 5 s); the fake logs
`graceful` per client and the check is never exact without it.
`--core-qos-late` demotes the core's process only, so the hub, spawned at the first connect,
keeps the default QoS; `--core-qos-late-tree` demotes the core and every descendant, the hub too.

Proof, tier A, 2.4 Msps, 60 s window, one client, `/auto`, core nice 0, channel queue 1 000 ms,
real channelizer, `--core-qos-late background`, alternating runs on a loaded host (load 11 to
45: no run is timing-valid; manifests are kept outside the repository):

| Run | Intake | Load start/end | fake-schedule lost | hub-node lost (gaps) | Byte check  | ELU   | Delay p99 / max |
| --- | ------ | -------------- | ------------------ | -------------------- | ----------- | ----- | --------------- |
| 1   | socket | 10.6 / 21.1    | 40.1 %             | (none)               | U = N exact | 1.000 | 2.6 s / 9.5 s   |
| 2   | hub    | 28.6 / 23.5    | 0                  | 38.3 % (4)           | I-S3 exact  | 0.989 | 0.55 s / 5.0 s  |
| 3   | socket | 45.1 / 32.6    | 65.0 %             | (none)               | U = N exact | 1.000 | 12.9 s / 12.9 s |
| 4   | hub    | 31.2 / 30.3    | 0                  | 78.0 % (8)           | I-S3 exact  | 1.000 | 2.1 s / 7.6 s   |

The hub kept the default QoS (`ps -o pri=` 31 before, during and after) and used 13 to 14 ms of
CPU per IQ second it read, with a 59 MB RSS (the 57.6 MB ring, sized then for the 2.4 Msps dial
rate; since sizing for 3.2 Msps it is 76.8 MB). What this shows: with only the
core demoted, taking the TCP read off the starved main thread stops the sender-side loss, and
every byte the core does not get is a counted, positioned skip, proven exact against the fake's
own count. What it does not show: the core still loses the same order of signal (the hub only
counts it), downstream stages still see the bursts after each stall, and a run with the hub
demoted too (`--core-qos-late-tree`) or a VM-wide freeze is not covered: there only kernel
buffers outside the frozen threads hold data.

## Direct channel input (2026-11-17)

A channelised decoder used to get its channel through the main thread: the `wavekit-chan` channel
socket was piped into a Node stream, and that stream into the decoder's stdin, so every channel
byte was read and written again by Node in small pipe writes. In `direct` mode the connected
channel socket itself becomes the decoder's stdin: the connector pauses the socket right after it
is created, before its `connect` event is emitted (a socket not paused by then starts reading as
soon as it connects), the decoder is spawned with that socket as fd 0, and Node destroys its own
copy as soon as the spawn has returned. Node never reads a byte of it; a hand-over of a socket that
has read anything is refused.

The mode is selected once per process, at startup, by `WAVEKIT_CHANNEL_INPUT=relay|direct`, both
written exactly so. Since 2026-11-22 unset or empty means `direct`; `relay` stays selectable. Any
other value (another case, surrounding spaces, a typo) stops startup with a
`ConfigValidationError` that names the variable and the accepted values, plus one error line naming
the same (the value itself is never logged); there is no silent fallback. There is no config key
or API route, and one info line names the mode. Direct is the default because a relayed channel waits for the core's main thread:
in the tier A hog runs of `scripts/bench/main-thread-budget.ts` a main-thread stall longer than the
channel's queue dropped 3-4.7 % of the dsd-fme channel's samples as `queue-overflow`, while a direct
decoder reads its socket itself. Scanner channel taps and scanner probe decoders stay on the relay in both modes: the
scanner reads a tap's samples in Node, and its probe pool fences a probe's channel input in Node.
`NetworkProducerDecoder`, `ExternalSdrDecoder` and raw fanout branches read no channel on stdin
and are not affected.

`bytesIn` of a direct decoder comes from `wavekit-chan`'s `stats` line, one every 5 s, which lists
open channels only: it counts the samples queued for the decoder (produced, less those a full queue
dropped), including samples still in the queue at the line; a run shorter than one period reports 0
and the last 0 to 5 s of a run are not counted. Nothing decides on this field; the status API only shows it. In `relay` mode nothing
listens for these counters, so the channelizer builds none.

Since Node holds no copy, a decoder exit no longer says why its input ended, and the channel's
terminal event decides: `closed {client-gone}` means the decoder went away on its own (today's
crash path), any other end of the channel (a centre move, the end of its generation, a release)
means the decoder only saw EOF, and it is restarted once with no crash accounting, whichever of
its exit and the caps worker comes first. That restart comes from the source-evaluation (caps)
worker in both orders, so it follows the worker's 300 ms debounce; with no caps for the source
(the source is gone) the decoder is held until they return. An exit with no terminal event waits
for one at most 2 000 ms, then takes the crash path; a stop, suspension or removal in that wait
records the exit as the crash it most likely was (its error and failure count, as the relay path
records them at the exit) but restarts nothing, and a placement move in that wait waits for the
crash's own restart. A requested stop releases the channel before the child is signalled, so a
stop never looks like a vanished reader.

After such an expected exit the core runs the adapter's own stop() once, after the child's last
output lines, within 5 s; an adapter whose cleanup outlives that is replaced by a new instance at
its next start. Stops and starts wait for that cleanup. A stop that waited and was superseded
meanwhile by a start (the operator stops, then starts again within the 5 s) requests nothing once
the wait ends, so the decoder runs again instead of the older stop undoing the newer start.

Two races keep today's handling. A channel socket found closed when the decoder is about to start
holds the decoder as a channelizer race (it is retried) instead of spawning it without input. A
channel that reports its client gone while the decoder still runs is handled as today's channel
claim; when the decoder then exits, the exit takes the crash path.

### Queue and branch depth from the stall budget (2026-11-22)

The buffers ahead of a channelised decoder are sized from the scheduling gap they must cover: the
worst lateness measured for an idle worker at load 135-209 on the dev host is 1.1 s. Both buffers
fill only while their reader is behind, so neither adds latency in steady state.

- The channelizer's input branch (main thread → `wavekit-chan` stdin) holds 1 000 ms of CU8 per
  side (`CHANNELIZER_INPUT_BUFFER_MS`): 4 800 000 bytes at 2.4 Msps, 2 048 000 at 1.024 Msps,
  9.6 MB per source at 2.4 Msps and 12.8 MB at the tuner's 3.2 Msps maximum (the fanout caps a
  side at 16 MiB). At 250 ms it congested in the hog runs and dropped 8.6 % of its input.
- Each channel's output queue (`channelizer.channelQueueMs`, bound 50-2 000 ms) is meant to hold
  1 000 ms: 384 KB for a 48 kHz cf32 channel (384 KB/s), 96 KB for s16 audio, 3.8 MB for ten cf32
  channels. That is its default; the budget harness can override it with `--channel-queue-ms`.

### Checking the symbol clock with synthetic IQ

[The clock probe](../scripts/bench/symbol-clock.py) measures sample counts and symbol timing
separately. Bundle [the adapters](../scripts/bench/symbol-clock.mjs) from the repository root
with the build command below. Put the bundle and the Python script together in an isolated
core image and run `python3 symbol-clock.py` there. It needs no network or receiver.

```sh
pnpm exec esbuild scripts/bench/symbol-clock.mjs --bundle --platform=node --format=cjs \
  --define:import.meta.url='"file:///app/dist/trial.cjs"' --outfile=trial.cjs
```

The input repeats four deviations at 4,800 symbols/s for a minute. Their 1,200 Hz
fundamental survives the 8 kHz voice path. The probe fits its phase in five intact
eight-second spans and checks a +490 ppm control. A short file alone cannot establish a
fast clock. For example, six missing 14 ms blocks remove 4,032 frames at 48 kHz, even
when the remaining symbols are exactly on time. The wideband scanner fills those gaps
with silence. The channel recorder marks them and writes only complete 10 ms blocks.
The raw csdr mixer and filter also retain a short tail at EOF. The probe prints the
actual counts before and after SoX so this loss can be distinguished from drift.

### Passive gain advice on unsigned 8-bit IQ

[Gain advice](API.md#passive-gain-advice) reads one I or Q byte every 256–767
bytes on the existing data event. The jitter avoids sampling the same phase of
a periodic signal. Each eligible source reuses a 256-bin histogram. At 2.4 Msps
the average is about 9,400 byte reads per second. A metrics tick every five
seconds counts occupied codes and the four sample ranges. Only a change in advice triggers a
tuner update.

Run the [offline sweep](../scripts/bench/gain-study.py) with
`python3 -I scripts/bench/gain-study.py` and NumPy. It compares the same
synthetic inputs at all 29 R820T gains. Of 2,175 validation cases, 36 met
the severe clipping rule. Reducing the simulated gain by the available
amount nearest 6 dB helped in all 36, by less than 1 dB in 16 of them.
The rule missed 168 of 188 improvements of at least 1 dB. It deliberately
favours fewer false alarms. No test of a narrow code distribution reliably
distinguished low gain from a quiet input and converter noise. A separate
quarter-rate carrier control rounds to both rails without clipping. It uses
only four codes and fails the minimum spread of 32 codes per interval.

The [cost trial](../scripts/bench/gain-advice.ts) compares the existing signal
level check alone and with the sampler on the same synthetic 10 ms blocks.
Its header gives the build and run commands. CPU is process time per signal
second over seven alternating pairs of 600 unpaced signal seconds per arm,
after warmup. Loop delay uses three paced pairs of two seconds per arm at
1 ms resolution. Deltas are medians of paired differences. This isolates
sampling and event dispatch and excludes the tuner, network and decoders.

Measured on an Intel i5-1038NG7 Mac with Node 25.2.1, in percent of one core.

| Msps | Level alone | With sampler | Added CPU | Added loop p99 |
| ---: | ---: | ---: | ---: | ---: |
| 2.048 | 0.0022% | 0.0103% | 0.0078% | −0.370 ms |
| 2.400 | 0.0024% | 0.0099% | 0.0078% | +0.402 ms |

Across both rates the delay differences ranged from −0.567 to +0.569 ms.
In an earlier trial before the occupied-code check, one 2.048 Msps pair
reached +2.003 ms. These short trials include scheduler noise and finish
before the first metrics tick. They cannot establish a worst case or
measure publication latency. No Pi measurement.
