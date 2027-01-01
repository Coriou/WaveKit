# Scanner rules and measurements

For a first scan, start with the [operator guide](../SCANNER.md). This page describes how
the core makes decisions. Measurements apply to the stated fixtures and hosts.

| Question | Where to look |
| --- | --- |
| How long does a sweep take? | [Hop planning](#sweep), [qualification](#qualification), [fair holds](#fair-holds), [worked example](#sweep-timing) |
| Who controls the tuner? | [Lifecycle](#lifecycle), [takeover](#takeover-and-impact), [restore](#tuner-restore), [passive jobs](#passive-job) |
| What can a client change? | [Job fields](#jobs), [regional plans](#presets-and-bandplans), [settings](#settings), [waterfall](#spectrum-and-waterfall) |
| Why did a signal appear or merge? | [Admission](#admission), [association](#association), [voice proof](#voice-proof), [channel gate and labels](#channel-gated-discovery-and-replay) |
| Why was audio kept or discarded? | [Digital voice](#digital-voice-recordings), [analog voice](#analog-voice-recordings), [decisions](#recorder-decisions), [noise quarantine](#noise-quarantine) |
| How does the store recover? | [Journal and retention](#storage), [upgrade and rollback](#upgrade-and-rollback), [older versions](#rolling-back-across-versions) |
| Which decoder identified a signal? | [Identify](#listening), [replay](#iq-capture-on-detection), [running decoders](#identification-from-running-decoders), [digital voice checks](#digital-voice-identity-checks) |
| How do I reproduce a result? | [Burst fixtures](#burst-iq-capture-fixtures), [quality benchmark](#quality-benchmark), [truth scorecard](#truth-scorecard), [troubleshooting](#troubleshooting) |

## Scanner and decoder placement

The scanner runs inside the core. The [web app](../WEB-APP.md#drawers) and CLI use
`/api/scanner` and the `scanner` WebSocket channel. The core spectrum service
(`/api/spectrum` and channel `spectrum`) feeds the detector and both waterfalls.

See the [scanner design](../superpowers/specs/2026-10-09-signal-discovery-scanner-design.md),
[scanner API](../API.md#scanner), [spectrum API](../API.md#spectrum) and
[component overview](../ARCHITECTURE.md#scanner).

While watching a source, the scanner supplies its current-epoch, gated energy centres
as extra dsd-fme activity candidates. Centres are rounded to the nearest 6.25 kHz
raster (initial ties upward). Each track keeps its previous raster centre until its
actual centre moves more than 500 Hz past the midpoint: distance > 3125 + 500 =
3625 Hz. This gives a 1000 Hz return deadband and at most 3625 Hz identity error.
The same stable centre is returned to the planner and used for coalesced notices;
back-and-forth midpoint jitter does not
force a planner pass. Only the current candidate set per epoch and decoder is retained. This allows digital voice on an unlisted channel
to receive a decoder without a protocol hint or VFO selection. Suggestions remain
subject to decoder band, passband fit, source ownership and CPU limits; energy alone
does not verify a protocol. Checked dsd-fme output must pass the existing verification
and receiver provenance rules. See [decoder activity placement](../DECODER-GUIDE.md).
The scanner also marks each dsd-fme candidate with its evidence: `digital` when a
digital-voice decode or replay success on that channel is under 6 h old, otherwise
`analog` when analog FM proof is under 15 min old (at most 512 proofs, the
ones nearest the tuned window's centre, each its discovery's newest). The planner uses this to keep digital channels in their slots and to rank
analog FM voice below unknown carriers.

## What it does and does not do

- Finds energy in the window a source is tuned to (in-window) or across wider ranges by retuning an rtl_tcp source (sweep).
- Classifies emissions from bandwidth, shape and the TDMA envelope. Live probes use dsd-fme, multimon-ng or direwolf. [Running decoders](#identification-from-running-decoders) and [IQ replay](#iq-capture-on-detection) provide further evidence.
- Never decrypts or handles keys. Detected encryption sets `encrypted: true`. The call recorder discards the call in progress, including any audio already recorded for it. The automatic audio route waits for positive clearance when `encryptionKnown: false`. See [digital voice recording safeguards and limits](../DIGITAL-VOICE.md#call-recordings).
- Confidence can be `activity` (energy), `candidate` (a hypothesis), `classified` (for example a trusted analog tone) or `decoded` (an accepted identity). [DMR confirmation](#digital-voice-identity-checks) needs two matching checked occurrences.
- Live offset probes cost an estimated half core each. The default limit is one at a time. Monitor jobs are unavailable. Configured rtl_433 decoders and IQ replay can identify ISM devices.

## Modes

### In-window

The job watches the current window of the source and never sends tuner commands. If an operator or an SDR++ relay client retunes, the job follows the new window: open observations end with `retune` and detection resumes after the settle time. Operator (non-scanner) retunes use their own 150 ms display settle and stale-content cap. Every frame, track and discovery is labelled by the core's tuning ledger (see [ARCHITECTURE.md](../ARCHITECTURE.md#tuning-trust)) on the samples it was measured on: `commanded` or `relay` only once the frequency and sample-rate frames the core flushed on this connection are past the settle, with no doubt since; the settle is the larger of `scanner.sweep.settleMs` of the link and the time the payload already in flight when the frame left takes to arrive (an estimate of 512 KiB: the two TCP buffers between the receiver and the core; 109 ms at 2.4 Msps, 1.05 s at 250 ksps), and a scanner hop's detected test-mode marker moves it earlier, to the marker (never before the frame itself); `unverified` before, after a reconnect until the core re-sends its tuning, and after an untracked retune.

A signal already on air when the proof settles is trusted from then on, never back-dated: its frequency, width and spectral shape are measured again from the first proven block, and a recording's pre-roll starts no earlier than that block. A recording ends where that trusted run ends (a doubt) or restarts (re-proven): the file closes like at a retune (cut `epoch-changed`), and a later snapshot records in the new run, from its start, or is refused `refused:tuning` while the tuning is unproven or the engine cannot place the samples after the proof (`tuningUnproven` on `GET /api/sources` says why, `engine:<reason>` for the latter, and counts the refusals).

The scanner's own hops keep their settle; a hop's samples are trusted only on the hop's own frequency frame, a sweep's dwell counts only those trusted blocks (the blocks before the hop's proof are settle time), and a hop also commands the sample rate (the job's, else the held one) when the ledger does not prove it on the current connection. When a reconnect or a doubt leaves the hop unproven, the sweep re-sends it itself (while it drives; a paused or source-down sweep re-sends it when it drives again), so the re-sent hop's blocks count toward its dwell; several doubts before that re-send starts are one re-send.

A visit whose hop never proves (a standing doubt) is left after 4 × the larger of its dwell and its settle, and at least 15 s (the time a job gets to see its first IQ; 15 s with the 1000 ms network settle and a short dwell), with nothing heard on it, and counted in the job's `hopSkips.unproven`.

### Sweep

The job takes the source's tuner lease and steps through a hop plan (ascending centres, with up to 80 % of the sample rate usable and overlap to cover masked bins). On each hop it settles (test-mode markers, or a timer when markers are not available), dwells, and either moves on or holds to confirm a track. The dwell is short: a hop with energy on it listens longer only for the channel gate's answer (below).

Sweep centres use whole hertz. The planner checks each requested raster channel centre and every frequency in a free range against the detector’s DC and edge masks, after exclusions. A narrow free range can sit entirely on one side of DC. Wider ranges use overlapping hops so a neighbouring visit sees the masked middle. This can lengthen the sweep. For example, at 2.048 Msps with 80% usable bandwidth, a 2048-point FFT and the default guard, a 1.74 MHz free range takes two hops and a 70 MHz free range takes 58. Check the preview for the resulting revisit time. If the DC guard leaves no usable bin centre inside the channel planning margin, the sweep returns an empty plan.

Two short free ranges share one capture when both fit clear of the masks. Exclusions include both endpoints. If an exclusion splits a free range in two, the planner tries to shift the centre so the nearest detector bins on both sides stay clear of the exclusion. It adds a visit if an edge still needs one. Preview refuses plans above 16,384 hops. A saved sweep over this limit stays paused and editable. The notice clears when the plan fits. Removing a temporary lockout can put the sweep over the limit again. While the plan is empty, the sweep stays paused even if the source returns or the tuner becomes idle. Resume checks the plan before tuning. Narrow the ranges, raise the sample rate or reduce the DC guard to fit.

When a sweep has no fixed sample rate and the receiver rate changes, it plans again before the first resumed tune. If you edit a paused sweep while someone else controls the receiver, the first tune on resume uses the latest planned window. After a range edit the sweep continues from the first window without a matching visit. A nearby centre alone cannot give the new window coverage credit. Clearing a lockout during a sweep can report that pass complete before every new window was visited.

#### Qualification

A channel gate needs 300 ms of signal to accept a track (100 ms in a burst range), longer than the 150 ms of a dwell, and a track reaches the sweep only once its gate accepts it. So when the dwell ends with energy the gate has not answered yet (a candidate), the visit listens on, once, for the answer: at most until the track is as old as the gate's minimum duration or the fifth block (when a class is available), whichever is later, plus 2 blocks (the track's first block, which its gate may not measure yet, and the one off block a gate run tolerates).

With 50 ms blocks that is 8 blocks (400 ms) from the start of a track under a 300 ms gate and 7 blocks (350 ms) under a 100 ms gate, so 250 ms or 200 ms more for a signal already on air on arrival, and at most 300 ms more on any visit (a candidate on air for 2 blocks when the dwell ends). The wait ends as soon as nothing is left to answer: the gate refused, or passed with a class to hold (the hold then starts on the same visit), or a passed track reads as nothing to hold.

Candidates that do not answer in time release the hop at the bound. A low reading ends no wait: early track snapshots come at blocks 1, 2, 5 and 20 and the gate's hysteresis carries a run across a weak block, so the highest reading of the visit decides. A track that passes early (a 100 ms gate) waits for its fifth block the same way, since a class read before it is a burst's.

No wait for what cannot answer or may not be held: energy on air for a single block (it may be noise; a signal still on air is caught next visit), a spur, an image, a truncated segment, a channel the gate cannot measure or that has not read the gate's lowest threshold (3 dB) in this visit, and a frequency that may not be held now (a carrier resting, or one waiting for a coarse sweep after a watch). Qualification keeps no memory of a failure: a candidate that was refused, not answered in time or passed with nothing to hold gets its wait again on its hop's next visit, so a call on that frequency is never skipped for what came before it.

The price is plain: a hop with a line it cannot resolve (one that reads 3 dB or more and never passes, a short strong burst the gate refuses each time, or in a job that holds nothing a line that passes each time) pays up to 300 ms on every visit, for as long as that line is on air. That is the cap of one epoch of a visit, however many candidates the hop has: a qualification and a class wait share it. A class wait is up to 150 ms past the dwell under a burst gate (a candidate opening at visit block 2 and passing at visit block 3 waits to visit block 6), so a voice call after a steady burst-gate carrier still gets its hold.

In the worst case a 140-hop plan with such a line on every hop gets 140 × 300 ms = 42 s more per coarse sweep, with default revisits (share 0.3, about 46 more visits) about 56 s. Measured in simulation on a 3-hop plan over 40 s with lines on every hop, in ms per sweep over an empty band: an empty band 0; six lines per hop too weak to pass, reading from about 2 to 5 dB, 600 to 680, steady or flickering; six strong 150 ms bursts per hop 510; a signals-only job with six strong steady lines per hop 380; one steady carrier per hop under a burst gate 180.

The wait counts in the visit, not in its holds: it spends none of `L`, of one coarse sweep or of `hold.maxHoldMs`. A candidate counts as heard only when it may qualify (on air for `minSurfaceBlocks` blocks and read at 3 dB or more in this visit), so a carrier still on air is not forgotten and no dwell listens on for its gap, while a weaker sighting on an empty channel neither hides that gap nor keeps old carrier evidence. A parked one-hop job never leaves its hop, so it does not wait; signals-only jobs and `hold.policy: "never"` do, since without the gate's answer no observation exists at all.

In-window and passive jobs have no dwell and are not told. Revisits favour busy hops: after every `round(1 / revisit.share)` coarse hops (share 0.3), the hop with the highest activity × time since the last visit is inserted again.

#### Fair holds

Every frequency is held like any other signal until a hold shows that it is a carrier: a confirm probe on each visit, and analog voice (`analog-fm`, `analog-am`, with `hold.policy: "hold"`) followed while it is on air. Only a frequency with positive carrier evidence is held under the carrier rules below.

- A visit's holds normally last at most one nominal coarse sweep (the sum of the hop dwells, at most `hold.maxHoldMs`): a confirm hold ends there, further confirm holds are chained only within it, and a follow is cut there unless the rules below let it run longer. The tracks left over are held on the hop's next visit. So that a short sweep can still confirm, a confirm hold may always run its class window up to 12 s plus the probe start latency (the longest built-in class hold, 10 s, with 2 s of decoder start), never past `hold.maxHoldMs`. A longer `confirmHoldMs` is cut to that bound, and the signal is probed again on the hop's later visits.
- The scheduler remembers per frequency what its holds heard. Overlapping hops share it, and it is kept across re-plans and while a preempted job waits (a core restart starts from nothing). It is forgotten after ten full visits in a row that could have heard the frequency and did not, evidence and retry budget together (a resting carrier too); time spent holding another hop or a source outage forgets nothing. A gap that a visit heard counts: a close and a reopening, a close and the end of the visit, a frequency that opens after the visit listened for it, or a visit that listened without hearing it at all.

  A gap of 1 s or more is a turnaround: the frequency is **traffic**. A close and reopening less than 1 s apart is a flap, which is carrier evidence. A reopening's gap is measured on air, from the last block of the closed track to the first of the new one, so the engine's 500 ms hang before a close and a gate's wait for a reopening do not count: a gap of 1 s or more always reads as traffic, one of 0.9 s or less always as a flap, and in between either, within one 50 ms block.

  A close with no reopening is counted from the close, because a reopening may still be waiting for its gate when the visit ends. A gap no visit heard (it went off while the hop was away) proves nothing. A visit restarted by an outage, a preemption or a resume heard nothing in between, so a close before the restart is no heard gap.
- **Traffic** (a heard gap of 1 s or more, or a decode) is held on every visit. Voice on it is followed for at most L from the start of the visit's holds, so that a QSO on one hop cannot hide a 28 s ID on another: L = max(one coarse sweep, 28 s − one sweep away − 5 s), where one sweep away is (hops − 1 + ⌈hops / 3⌉) × hop time + settle + (`minSurfaceBlocks` + 1) blocks. With 1.15 s hops (1 s settle, 50 ms blocks) L is 19.55 s on 2 hops, 18.4 s on 3 hops and 11.5 s on 7 hops; on a plan whose hops are longer, L is one coarse sweep.

  These follows, carrier holds and recording holds share L per hop: between two visits of any hop, the other hops' follows, carrier holds and recording holds last at most L in all, with three exceptions below: a hold for a voice recording (see Recording), the voice floor and the wait for a voice answer (an 8 s watch is not cut, but counts; a carrier hold's 1 s hang to class a gap ends within L too, and a visit restarted by an outage, a preemption or a resume keeps what its holds already spent; the time a job was paused is not counted, while a source outage is, because the job keeps ticking through it, so the other hops wait less, never more), so a busy hop followed on its coarse visit and again on a revisit gets L in all.

  A follow that ends sooner (the over ended) leaves the rest of L to the next one, and its hop is followed again on its next visit. **What L does not bound.** Voice on traffic is followed at least 1.5 s even when nothing is left of L (the voice floor: the recorder cannot answer voice sooner, and a landing that left earlier would never get its voice hold), unless its hop still owes a sweep for its own last voice hold. A recording session of the hop that has started and whose voice answer is still to come keeps the hop up to 3 s more, once per visit and again on each later visit (the wait for a voice answer).

  That wait only adds time: a track that qualifies while it runs (a voice keying up beside a neighbour whose session is still being judged) is held as it would have been without the wait, within L and `hold.maxHoldMs` from the start of the visit's holds, so its voice still gets its voice hold rather than ending with the wait's 3 s. Both spend L but neither stops at it, so a hop whose visit pays both takes up to 4.5 s, and each visit pays them again.

  Per coarse sweep that adds at most 4.5 s for each visit of a hop with such a signal on air, on top of L: with revisits (share 0.3) about 1.3 × 4.5 s per such hop, so 5.85 s for one and 58.5 s for ten. With a recorder answering "judging" on every visit, 1.15 s hops measure visits of 5.65, 4.15 and 4.15 s. On a classed signal that never reads as voice, on a traffic frequency, the wait can cost up to 3 s per visit with no recording to show for it.

  Measured through the whole scanner over 300 s (3 hops of 1.15 s, a wide steady FM signal on air 20 s at a time with 1.5 s gaps, a 29 s voice ID on another hop every 47 s) that wait never ran: its follow outlasts the 3 s. What this signal costs is the follow itself: 18.75 s of each 23.45 s sweep, with no voice answered and no file, and no carrier evidence, since each hold hears the gap. There is no memory for this on purpose: a rest of this kind has lost real calls before.

  Once a hop has waited L for them (or after a watch, a recording hold or a decoded follow longer than one coarse sweep), every hop gets a coarse visit before the next long follow, with no carrier hold in that sweep, and voice on the hop that spent it is only probed until then; an activity revisit of that hop until then holds no voice either, so a voice heard on it after an 8 s watch is held from its next coarse visit, once the other hops had theirs (a revisit straight after the watch could otherwise hold it to its end while another hop waited past L).

  A 28 s call on a frequency already known as traffic (a second ID on the same channel) is therefore heard for at most L in one hold, and its end can be missed (measured on 3 hops: 18.15 and 20.8 s of 28 s, where a follow to `hold.maxHoldMs` heard 27.05 s). A call a decoder confirms during its probe is followed to `hold.maxHoldMs` (not cut to L); only a decoded follow that reaches L sets the lock, so a channel of 10 s decoded calls is followed call after call.

  A decode without a follow (policy `confirm`, voice not recorded) ends the probe: the frequency is probed again on later visits, so a new call after a turnaround is identified too.
- **A frequency not known yet** is held on every visit, and each hold watches it for at most 8 s, after its probe if it has one, never `hold.maxHoldMs`. A gap heard during the hold settles it either way. If it was already on air when its hop was first visited (at the job start, for example), on air without a break for those 8 s is carrier evidence. So a new carrier keeps the other hops waiting for 8 s once (plus up to 1.05 s to class a gap). Five carriers on air when a 60-hop plan of 1.15 s hops starts lengthen its first sweep from 69 s by at most 5 × 9.05 s, to about 114 s plus revisits (measured 109 s).
- **A call whose start the sweep saw** (a full visit of its hop missed it before it appeared) may be longer than 8 s, so 8 s on air is no carrier evidence for it. After its first 8 s watch, every hop gets a coarse visit (with no carrier hold in that sweep), then analog voice is followed on until it has been on air for 30 s since it was first heard; the sweep away in between is not heard. Later holds watch it for 8 s again, each after a coarse visit of every hop.

  On air for `hold.maxHoldMs` with no close heard and no full visit missing it, it is a carrier. So a carrier that switches on mid-job keeps the other hops waiting for 8 s, then at most 30 s of its run less a sweep, then 8 s per sweep, and a 28 s ID on another hop is still detected. Two such calls at once share the time: on a 7-hop plan the second may end while the sweep is away (detected 14.4 s after its start and heard 8.2 s of 28 s, against 4.5 s by one confirm probe per visit).
- **What a 28 s ID gets.** With one tuner, two calls on different hops cannot both be heard to their end, and detecting every call comes first. This holds for the plans it is tested on: 2 to 7 hops of 1.15 s with bounded competing activity (at most one carrier, one busy channel and one other call). On a plan whose coarse sweep is longer than the ID (a 60-hop plan takes 69 s without holds), a 28 s ID can start and end between two visits of its hop.

  On the tested plans, a 28 s ID that starts after the job's first sweeps is detected while it is on air, except rarely when a QSO and a second call are both on air on other hops (about 0.1 %, below). On a plan without revisits it is heard at least as long as one confirm probe per visit (the dwell and the confirm hold on each visit of its hop) would hear it. With revisits, that scan can visit the hop more often, and an ID detected late can be heard a little less (measured: up to 0.7 s less, on a 7-hop plan, for an ID detected more than 12 s after its start).

  It is heard to its end when two things hold: no other call whose start the sweep saw is on air at any time during it, and it is detected at least 8 s plus one sweep away plus two blocks before its end. One sweep away is every other hop's dwell, one revisit per three coarse hops and the settle when its hop is tuned again: (hops − 1 + ⌈hops / 3⌉) × hop time + settle. With 1.15 s hops (1 s settle) on 3 hops that is 4.45 s, so the ID must be detected within 15.45 s of its start; on 7 hops, 11.35 s and 8.55 s.

  An ID that is detected later (its hop was just left, behind other hops' holds), or that shares the air with another such call, may end while the sweep is away: on a 7-hop plan, an ID detected 12.35 s after its start is heard 8.15 s, and its hop is back 300 ms after its end.
- **A carrier** has positive carrier evidence: a hold heard it on air without a break for 8 s (for `hold.maxHoldMs` if it was traffic or a call whose start the sweep saw, with no decode), or heard it flap. After each hold it rests for twice that hold's length on average (from 1 to 3 times its length, spread so retries do not lock onto regular overs). A frequency that was traffic before, or whose start the sweep saw, rests once its hold's length instead (a repeater whose tail bridges its turnarounds is on air for minutes without a break, then gives an ID).

  A flapping carrier rests twenty times its hold. An emitter never known as a call (on air since before any visit saw it start, no turnaround heard) earns that from its first flap; a frequency known as a call earns it only with a second flap heard soon after the first, with no turnaround heard in between: within 2 × min(one coarse sweep, 8 s) + 1 s + 6 blocks + the dwell of listening, counting the visit that hears it from its tune and the earlier visits of its hops while they held (with 1.15 s hops and 50 ms blocks, 9.35 s on 3 hops and 18.45 s on 7 hops).

  A carrier that flaps faster than its holds last flaps in every hold, and two flaps of consecutive holds are less than that apart, so it earns the rest from its second flap; one quick turnaround does not make a QSO rest twenty times longer. At most one carrier hold runs per coarse sweep, and each lasts at most one coarse sweep, at most 8 s and at most what L has left (it is skipped when nothing is left). A carrier that never flapped but that a full visit missed (it went off air, which a steady carrier never does) no longer rests: it is held in every sweep's carrier slot.

  And a dwell that misses such a carrier while its retry is due listens on, at most 1 s more, for the gap: still off after 1 s, it is traffic. So a steady carrier takes about a third of the time (at most half), a known call about half (at most two thirds) and a flapping one at most an eleventh; on a 60-hop plan of 1.15 s hops a sweep with a carrier hold takes 77 s instead of 69 s. A carrier whose retry is due qualifies like any signal when its gate has not answered yet, so these shares hold under a 300 ms gate too; this is the sweep's one carrier slot, and the wait adds at most 300 ms to it.

  A resting carrier gets no qualification. A heard gap of 1 s or more, or a decode, makes it traffic again. A carrier that was already on air when its hop was first visited counts as no activity, so its hop gets no revisits for it.
- Why a carrier still costs a third of the time: a QSO already on air when the job starts can show carrier evidence (an over heard for 8 s without a break). It becomes traffic again only when a hold hears one of its turnarounds. That happens at a rate of about the carrier's share of the time divided by the over period, so 45 s overs are found as traffic after about 138 s on average. A carrier share of a sixth would double that and hear such a QSO less than one confirm probe per visit did.

  Retries also tend to start just after a turnaround (a retry due while the frequency is off waits for the next over), which is why a missed visit makes a carrier be held every sweep and a due retry that finds it off listens for the gap: a QSO of regular overs on any hop or hop overlap of 3- and 7-hop plans is then heard at least as much as one confirm probe per visit heard it (at least 18 % more in the measured 45, 35, 25 and 20 s overs).
- Analog voice is followed while it is on air (after the digital-voice check probe, or at once when no confirmation is needed), then for `hangMs`. A new call on the same frequency during the hang is followed on, within the same bound, unless the recorder showed the followed transmission ended (see Recording: one transmission, then the sweep). On a frequency not known as traffic the hang lasts at least 1.05 s, whatever `hangMs` is, so the gap is classed; it may run that far past the hold's bound.

  A track that closes during its probe is held in its hang too. A track too young to be classified when the dwell ends (4 blocks or fewer read as a burst) whose spectrum reads as analog voice (an FM voice width, or an AM voice width with a narrow or peaked shape), or that just passed its gate as a candidate of this visit (its frequency then rests if nothing comes of it), makes the dwell wait once for its fifth block, so a call labelled late can still be followed; any other young burst leaves at the dwell. Signals-only jobs do not hold.

- **Quick turnarounds: the accepted exception.** A QSO whose turnarounds are under 1 s cannot be told from a carrier that flaps (a 0.5 s gap reads like the 0.3 s gaps of a carrier on air 20 s at a time), so it is held as a carrier and heard less than one confirm probe per visit heard it. Measured over 900 s with four seeds, a QSO on hop 0 beside 28 s IDs on the last hop: with 0.3 to 0.9 s turnarounds 371 s of air heard against 1659 s on 3 hops, and 300 s against 1018 s on 7 hops; with 0.5 to 1.5 s turnarounds 805 s against 1612 s and 540 s against 980 s.

  The same holds for a QSO that starts mid-job: from 60 s with 0.3 to 0.9 s turnarounds, 430 s against 1219 s on 3 hops (about a third) and 442 s against 912 s on 7 hops (about half). Every ID is still detected. A QSO with turnarounds of 1 s or more is heard more than one confirm probe per visit heard it (1.4 to 1.6 times on those scenes), with one known exception: on 3 hops, a QSO on air from the job start can be heard a little less, as with seed 22 of that scene (354 s against 370 s, 4.4 % less).

  Those measurements predate verified voice history (see Recording): once the recorder has recorded a voiced over of such a QSO, its flaps no longer cap a recording of that over, but the history never holds the hop across a turnaround: when the over's squelch closes and the reply opens within the recorder's hang, the over's transmission has ended, so the hop is left and owes its forced coarse sweep (through the production composition, a 900 ms turnaround after a recorded 6 s over leaves the hop within 1.5 s of the over's end and the sweep runs before the hop is held again; an over held as voice past L is left at its squelch close with a 900 ms or a 1.031 s turnaround alike); the shares above were not measured again.

#### Recording

A sweep waits for the scanner's analog voice recorder (see [Analog voice recordings](#analog-voice-recordings)): while the recorder reports a transmission being recorded in the window of the hop the sweep is tuned to, the sweep keeps the hop instead of leaving it when its holds are done: up to what L has left from the start of the visit's holds (never past `hold.maxHoldMs`), re-checked every 250 ms, and left at the first re-check that finds the recording ended.

**The exception: record whole voice** (the chosen policy). While voice is on air in the recorded transmission (classed `analog-fm`, passed the voice gate, and voice heard in that transmission within the last 2 s of the audio the recorder has judged), the hop is kept until that transmission ends, up to `hold.maxHoldMs` from the start of the visit's holds (60 s by default) whatever L has left, so a 28 s ID is recorded whole. The voice hold ends when that transmission's squelch closes, even when the recorder's `hangMs` joins the next over into the same file, and whatever hold runs meanwhile (a probe or follow of another signal in the window): the recorder names the voiced transmission (its track) with each voice answer, the sweep remembers that name when the voice hold starts and asks the recorder every 250 ms while the hold is on (and at the block after every track close outside the recording hold: the tracker's max-duration rollover reports a close and its successor's open in one block, and asked between the two the recorder would read the rollover as the transmission's end), and the voice hold ends at the first answer that is not voice of that transmission or names another transmission.

With two voiced channels in the window the recorder names the first voiced one (the session opened first) and lists every voiced transmission still on air with its state (voice on air, or quiet with its track still open); the sweep then judges the transmission it remembers by its own entry, so a neighbouring channel's voice is no end of it, and a transmission no longer listed has ended.

**A hold follows the transmission on its own frequency.** Each voice answer carries the frequency its recording demodulates, and a hold names only the voiced transmission whose frequency lies in the held signal's band: its centre ± half its occupied bandwidth (at least 2 kHz, so a narrow signal recorded by a channel up to 5 kHz off, as the recorder joins them, still matches), plus 3 kHz (the recorder hears ±8 kHz around its frequency and FM voice deviates up to ±5 kHz).

Of several there (a wide merged signal reaching the next channel), the one closest to the signal's centre. The held signal is the one the visit committed to. The commitment is made at the first recording check of the visit that answers voice on air anywhere in the window (during a follow, probe or hang of analog voice, at the keep of the hop for its recording, or at a re-check of that keep), to the signal held then: the voice is that signal's own, or a neighbour's beside it, which is then known to be no transmission of the held signal.

A held signal whose track already closed is committed to only for its own voice, never for a neighbour's heard after its close. For a neighbour's voice the held signal is committed to only when it can be analog voice (labelled as such, or still too young to label with the spectrum of analog voice); a steady line, an unlabelled carrier or a signal waiting for a decoder beside a voice is no commitment, and the visit names voice by the signal it holds, so a lone voice beside such a line is named and held to its end.

Nor is a held signal committed to for a voice that lies on another open track whose band overlaps the held one's, their centres under 10 kHz apart (a 12.5 kHz channel step less a fifth of it for the error of the readings, so tracks on adjacent 12.5 kHz channels are never joined however wide they read): a voice keyed beside a steady line joins the line's track, which reads wider and centred between them, so the voice is that track's own; the check commits to nothing, and a hold of the voice's track commits to it by its own voice.

A voice on another channel is still a neighbour's, and the check commits to the held signal. That commitment is tentative when the held signal shows itself to be no voice of its own: its hold was a watch or a follow that no decoder confirmed and that ran to its cap with the signal still on air, whatever the cap's length (the 8 s watch of a frequency not known or with carrier evidence, a longer one of a call whose onset a visit saw, or the follow of a frequency known as traffic to what L has left), or the commitment was made at a re-check of the wait for a voice answer (whose band is the window's, not a held signal's).

A commitment whose signal never voiced is tentative too while its track has stayed closed for 2 s or more (twice the 1 s turnaround gap; a close is reported about 500 ms after the last block on air and a reopening at most 350 ms after its first, so a gap reads at least 150 ms shorter than on air and any turnaround under 2.15 s keeps it firm) with no successor on its frequency; a reopening makes it firm again. A tentative commitment passes to the voice's own signal as soon as a probe, follow or hang holds that signal and a check names voice in its band, provided the committed signal never voiced in the visit; so a voice beside a steady line followed first is still held to its end.

A commitment made during any other hold (a follow, probe or recording of a signal that showed no carrier) is firm. A check that answers a recording with no voice commits to nothing: with no voice on air anywhere in the window, a first signal that never voices is no commitment, and a later hold of another signal names that signal's own voice. The commitment is kept whatever signal a later hold sits on, and while the committed signal's track fades closed (a reopening of the same track carries on with it); while it is closed the visit names no transmission at all, never a neighbour's.

It moves to an open track within 6.25 kHz of the closed one (half a 12.5 kHz channel: a max-duration rollover's successor), never to the next channel, however wide the closed track read. It is dropped when the visit's voice hold ends (its transmission ended, or another is voiced), when the committed track is flagged (truncated, an image or a spur), and when the tracker starts a new epoch. A hop kept for its recording probes a neighbour that qualifies meanwhile, and that probe holds the neighbour's signal, but the visit still names its transmission after the committed signal: with the neighbour voiced and the held signal's own transmission not named yet (its recording not voiced yet), the neighbour's over is never adopted, and its end never ends the hold.

A follow remembers only that transmission, and a hop kept for its recording gets its voice hold (to `hold.maxHoldMs`) only under that transmission's name: with only a neighbour voiced in the window (the held signal's own recording refused a slot, or not voiced yet), the hop is kept as for a recording that is not voice, within L, and the voice hold starts at a later check once the held signal's own transmission is voiced. Three rules keep a lone voice beside a line whole, as it was before holds were named by band.

At a keep of the hop whose check answers voice the held signal's band does not name, when the held signal showed no voice of its own (it cannot be analog voice, or its hold was a watch or follow no decoder confirmed that ran to its cap with it on air) and the visit's commitment, if any, never voiced, the voice is named for the open analog voice signal of the window, not held yet in this visit, whose band holds it (the closest to its centre): that signal takes the commitment, and the voice hold starts at once, whatever lock another hop's long hold left.

Once a probe or follow names its held signal's own transmission, an earlier keep of the hop for a recording that was not voice no longer bounds the visit's holds to what L had left: the hold's own cap still ends it, and the keep there gives the voice hold. A signal only hinted as voice to come (its spectrum read as analog voice, not labelled yet) takes no neighbour's commitment for a voice that lies in another open signal's band that can be analog voice, until the visit has held it in a probe or follow: a line kept only for the recording would never release it while it stays open.

A voice answered before any signal of the window holds it still commits to such a line, which may be the ID voicing later. Measured through the production composition on 2 hops (1000 ms settle), a 28 s ID beside a line 25 kHz below (a carrier or sub-tone keyed 4 s before it, a steady, analog-labelled or probed line held at the landing with the ID keyed 3, 6 or 9 s in, a line hinted as voice to come) is one file of 25 s or more in every case, where the band rules alone cut it at the line's 8 s watch or at L into two files.

A neighbour already talking when the sweep lands may be named first, but it is not remembered, the hold is not named after it, and its overs do not end the hold: the recorder's `voiceEnded` (a voiced transmission ended and another over joined its session) carries the frequency of that session, and while the visit remembers no transmission only one in the held signal's band ends the hold. A neighbour's, or one of no known frequency, reads as a recording that is not voice, so the hop is kept within L at most.

Ignoring it is the safe error: a turnaround of the held signal read that way costs at most the hold's own bound, while ending on a neighbour's would lose the held ID and owe a full coarse sweep before the hop is held again. Once a transmission is remembered, its own end rules as before. With no voiced transmission in that band (or none of known frequency), nothing is named until a later answer has one. Measured through the production composition on 3 hops: a 28 s ID every 70 s with a neighbour 25 kHz up talking 3 s on, 3 s off from 6 s before each ID (50 ms settle).

Before this rule a follow remembered the neighbour at 5 landings, and the ID was cut at the neighbour's overs. Since the rule no hold names it. In that scene 1 to 4 of the 5 IDs per run are recorded whole (25 s or more in one file; 2 in the run that counted refusals), and the rest are lost while the neighbour's back-to-back overs hold both of the source's two recordings: that run refused 9 of the IDs' observations a recording slot (57 refusals).

With the 1000 ms network settle and a weaker neighbour keyed with each ID (two overs of 10 s and 8 s), every ID is landed on during a neighbour's over and all 5 are recorded whole in each of 3 runs (27 to 29 s in one file, no slot refusal). A voiced transmission whose recording stops while its track stays open (the recorder gave its slot to another candidate) is listed as unrecorded until that track closes: the eviction is not read as its end, but no file is being made of it any more, so it is held like a recording that is not voice, within L and never to `hold.maxHoldMs`: a hold past L buys no recording and costs the other hops their IDs, and under a repeater's hang it would run on across the replies.

Its track's close ends the hold sooner; either way the hop owes every other hop its coarse visit before it is held again, with no activity revisit of it meanwhile. Measured through the sweep simulator on 3 hops: a 28 s ID with a neighbouring channel of its window voiced at 3 to 6, 9 to 12, 15 to 18 and 21 to 24 s is held in one visit to its end and heard 27.1 s; judged by the name alone it was left at each of the neighbour's overs (3.05, 9, 15.2 and 21.15 s) and heard 13.9 s.

How long the recorder went unasked never ends it, so a stalled event loop does not cut a held over short, and a turnaround hidden inside such a stall still ends the hold once the next over is named. On simplex a turnaround closes the squelch, so the hold never runs across a QSO turnaround. Through a repeater the hang carrier keeps the over's track open across a turnaround shorter than the hang, so only the audio can show the turnaround: **until the hold reaches L a quiet under 2 s does not end it, so the hold carries a speaker's pauses and may run across overs; past L it must be continuous voice.** Once the hold has reached L, a quiet over 1 s in the audio ends it, whatever the name of the transmission (the recorder reports the longest quiet since the sweep last asked, the sweep knows L).

A pause reads about 300 ms less than it lasts, in 100 ms steps once it has ended (a quiet still running reads in finer steps, as the audio is judged), so the first reading that ends it is 1.1 s at most and a pause of about 1.4 s or more ends it; synthetic speakers of 3 to 5.5 syllables a second with breaths of 0.25 to 1.2 s read at most 0.9 s and are not cut. The hold then falls back at most 2.85 s after the last word (the audio is judged 1 s behind the air, a voiced window ends up to 0.5 s after the last word, then the first reading over the limit, 1.1 s at most, and the 250 ms re-check), against 3.75 s before L, and the forced coarse sweep follows.

**No quiet limit tells a turnaround from a long pause.** Under a repeater's hang a turnaround is a quiet on a carrier that never drops, just as a speaker's pause is: a 1.5 s turnaround with the reply keyed at the hang's end reads 1.1 to 1.6 s (1 s ones 0.6 to 0.7 s, 1.4 s ones 1 to 1.3 s, 2 s ones 1.6 to 1.7 s), and a pause of 1.4 to 1.9 s reads the same 1.1 to 1.6 s, so some of each fall on either side of any limit in that range. A turnaround cannot be told from a pause by quiet time alone; the loss of the CTCSS tone in the hang would tell them apart on repeaters that drop the tone, and is not implemented.

The limit sits at the bottom of that overlap because the two mistakes cost differently: a long pause past L read as a turnaround ends the hold, and the rest of that transmission is a second file when the sweep comes back while it is still on air, or a lost tail when it does not, but the transmission was heard from the catch to L (about 26 s on a large plan), so it is a split file, not a lost ID; a turnaround read as a pause holds the hop on into the reply, up to `hold.maxHoldMs` with no new transmission heard, while IDs on the other hops go unheard.

Measured through the whole scanner (synthetic, 900 s, one seed, 1 s settle, a QSO of 5 to 30 s overs through a 1.5 s hang with each reply at the hang's end, and a 28 s synthetic ID every 44 s on the last hop, 19 IDs): on 3 hops, with a 1.15 s limit 7 of the 14 holds of the QSO's hop ran past 50 s, the longest to `hold.maxHoldMs`, and 8 of 19 IDs were missed; with 1 s, none of 22 holds ran past 50 s (the longest 45 s) and 3 IDs were missed.

On 7 hops, 6 of 15 holds past 50 s and 9 IDs missed with 1.15 s; none of 21 (the longest 36 s) and 2 IDs with 1 s. On 3 hops fewer of those IDs got a file of 25 s or more (6 with 1.15 s, 3 with 1 s; 1 and 1 on 7 hops). The split cost of a monologue: two 28 s synthetic IDs joined by a 0.8 or 1.2 s breath (one transmission of 56 to 57 s) stay one file of 51 to 56 s on 3 and 7 hops with either limit; joined by a 1.4 s breath, past L, the breath reads 1.1 s on 3 hops and the transmission is two files of 29 and 25 s with 1 s (one of 56 s with 1.15 s), while on 7 hops it reads 1 s and stays one file of 52 s.

A 2 s pause 6 s in, before L, stays one file. A turnaround or pause the limit does not catch ends at the next quiet over it, a squelch close or `hold.maxHoldMs`. Measured in simulation on the scene below, without that limit, with the QSO through a repeater (a 1.5 or 3 s hang, the sweep seeing a track per over), 15 and 34 of 152 IDs on the other hop are missed on 3 hops and 14 and 38 on 7 hops (a 1.5 and a 3 s hang; 33 and 13, and 42 and 23, heard for at least 25 s), against none on simplex; with the sweep seeing a track per carrier, 5 and 35 on 3 hops and 8 and 41 on 7 hops (96 and 33, and 73 and 22, heard for at least 25 s), since a 3 s hang joins most overs and the hop holds again when the sweep is back.

A hop kept within L for a recording that was not voice at that moment (a pause in the speech) gets the voice hold when voice next answers, unless the recording can by then only be of frequencies with carrier evidence and no verified voice history: it then stays within L. A recording whose voiced transmission has ended is never kept, whatever the frequency's voice history: when the recorder's `hangMs` joins the next over (a reply, a kerchunk) into the same file, the recorder reports that the voice lies before the squelch last closed and reopened (a reopening needs RF silence: the tracker's max-duration rollover at 120 s, which closes a track and opens its successor at the same sample, or one opening within one 50 ms engine block of the close, is the same transmission and keeps its name; a track opening after a close the service cut, a retune or a stream change, is no reopening either), and that ends the visit's voice hold as a squelch close does (whether a voice hold, a follow or nothing held the voiced over): the hop is left at once and owes every other hop its coarse visit. Voice history only lifts the carrier cap on a recording of the voiced transmission itself, never a hold across its turnaround.

**One transmission, then the sweep, for follows too.** A probe, follow or hang of analog voice that is no voice hold asks the recorder every 250 ms as well (and at its track's close), and remembers only the voiced transmission on its held signal's own frequency (see A hold follows the transmission on its own frequency below): a neighbouring channel the recorder names first is never remembered, so the hold does not end with it. While voice is on air anywhere in the window, named after the hold or not (the held signal's own recording may have been refused a slot), an unbroken watch ending then is no carrier evidence for the held frequency, whether the hop is kept for its recording or left (at L, or under the lock a long hold set).

That transmission's end spends the visit's voice hold as a voice hold's end does: its squelch close leaves the follow to its hang, and once another transmission is on air (the recorder's `voiceEnded` when the reply joins its session by `hangMs`, or voice named otherwise) the follow ends at once and the hop owes every other hop its coarse visit; the hop is not kept for the reply, which gets its voice hold only when the sweep comes back to the hop.

A follow that leaves while the transmission it remembers is still on air (cut at L) owes the same sweep when it could have held that transmission; one barred from that voice hold (its hop still owing a sweep, or a revisit right after a watch of the hop, such as a repeater's kerchunk just before its ID) recorded none of it, so the hop's next coarse landing may still hold it whole and only activity revisits of the hop wait for the sweep: a kerchunk before an ID costs the ID at most one landing.

With no recorder session to name the transmission (none answered during the visit), the follow's squelch close alone owes that sweep before any later voice hold on the hop (without the long-hold lock a voice hold sets); the follow itself may still run on into the reply within its own bound (L). With no recorder configured at all nothing names a transmission and no close bars a voice hold, so the rule has that exception: a follow can span a reply within L (left 18.55 s after the landing in the scene below) and a revisit of the hop may come before the coarse sweep has visited every other hop.

**The cost: traffic follows get shorter, and the reply is heard on the hop's next visit.** Measured through the scheduler alone on 3 hops of 1150 ms (1 s settle) with a fake recorder: traffic on hop 0, a first over voiced for 6 s from the landing (its close seen 500 ms later), 1.05 s of silence, then a reply to 30 s after the landing, joined into the over's session. Before, the follow never asked the recorder: it ran to L (the first question 18.55 s after the landing), the reply then got its own voice hold, and hop 0 stayed 31.05 s, settle included, so IDs on hop 1 at 9 to 14 s and on hop 2 at 15 to 20 s after the landing got no listening time.

Now hop 0 is left 7.5 s after the landing (the first re-check after the reply surfaced), hops 1 and 2 have their coarse visits from 7.5 to 9.8 s, and hop 0's next visit, 9.8 s after the landing, holds the reply to its end. Those IDs still get no listening time in that scene, since the reply is a real transmission recorded meanwhile, but no chain of replies holds the hop: each over is one hold, then the sweep. With no session the follow runs to L (left 18.55 s after the landing), the sweep runs, and the reply is held on the next visit.

Through the production composition, a 6 s over followed by a reply 1,031 ms later is left when the reply surfaces (9.58 s, at most 650 ms after it keyed up), the sweep runs, and the reply is held from the hop's next visit on. Later voice in the same visit, once its voice hold ended, keeps only what L has left, and so does every later hold of the visit. Then every other hop gets a coarse visit, with no activity revisit of the held hop meanwhile, before the hop is kept again: the next over of the same QSO gets its voice hold when that sweep comes back to the hop, from the point it is caught.

Voice holds are per hop and per transmission: another hop's long hold (an 8 s watch of something unknown, or its own voice hold) never takes one away, so a transmission caught during it is still one file from the catch to its end. So voice holds on different hops add up: each of the other hops can hold one transmission before its own hold owes this hop a coarse visit, and a hop can wait up to (N − 1) × `hold.maxHoldMs` on a plan of N hops, plus sweep overhead (the other hops' dwells and revisits, at most (N − 1 + ⌈N / 3⌉) hop times, and what a visit adds to them: a qualification, a stale discard).

Measured in simulation with 1.15 s hops and every other hop talking without end: the last hop is first reached at 122.3 s on 3 hops (two holds of 60 s and two dwells) and at 366.9 s on 7 hops. A plan change keeps what a voice hold owes: a new hop that takes over the held hop's window (more than half of the narrower span shared, so both parts of a split hop, or a wider hop over it) stays locked until every other hop of the new plan had its coarse visit, except a hop whose whole span an old hop already visited since the hold ended covered.

A hold's window that the new plan drops leaves nothing owed, and the hops a shrink removes are no longer owed. Carrying the locks over takes one sweep of both plans' spans sorted by start and a compact bit set per lock: measured on 1,025 hops with every hop but one locked at load average 10, 2 ms for an unchanged plan and 8 to 14 ms for a changed one (146 to 176 ms when each lock was a set of hop numbers). A carrier or a repeater hang after the voice, or a stuck carrier, keeps the hop at most L: once no voice has been heard for 2 s (about 3.5 s after the last word, because the recorder judges audio 1 s behind the air, or over 1 s past L as above), the hold falls back to what L has left, and is left at once if L is already spent.

A shadow recording (not classed yet) never keeps the hop, so a shadow on a carrier costs a visit nothing. A classed recording whose voice answer is still to come keeps the hop for that answer, once per visit: at most 3 s (the 2 s of audio the recorder waits for, judged 1 s late), and it asks again at that end, so voice answering in time still gets its voice hold and a landing is not split by leaving just before the answer. Nor does a follow of analog voice on a frequency known as traffic leave before the recorder can answer, whatever L has left: it runs at least 1.5 s (1 s behind the air and one 500 ms window), since one long hold on another hop leaves no budget until every hop has been visited; not on a hop that still owes its sweep.

Voice on a frequency with carrier evidence (a heard close and reopen under 1 s counts) is not held that way, so a landing there still leaves at the dwell.

**Its cost, measured** in simulation on the scene of a QSO (overs of 5 to 30 s, 1 to 3 s turnarounds) on hop 0 and 28 s IDs on the last hop, 900 s, four seeds, QSO from the job start and from 60 s (152 IDs per plan): no ID on the other hop is missed on 3 or 7 hops, and 45 and 49 of those IDs are heard for at least 25 s, where a recorder without the voice hold hears none that long. The QSO is heard 340 s per run instead of 425 s on 3 hops, and 256 s instead of 307 s on 7 hops: less than with no recorder (422 s and 297 s), whose follows run on into the next over within L, since a follow now ends with the over it heard (before follows asked the recorder: 12 and 1 IDs missed, 27 and 23 heard for 25 s, the QSO 421 s and 333 s).

A lone 28 s ID is kept to its end: of 41 start times from 20 to 40 s, 38 are heard for at least 25 s on 3 hops and 19 on 7 hops (the rest were detected late), where L alone heard none that long. A new signal in the window is still probed or followed meanwhile, within that same L: every later hold of the visit ends by then, and new traffic evidence does not shorten it. This counts as a long follow (it spends L and sets the lock); a recording that is not voice is not kept while the lock holds, and a hop is never kept for it on a parked one-hop job, a signals-only job or under `hold.policy: "never"`.

Nor is a hop kept when the recording can only be of frequencies with carrier evidence and no verified voice history (the recorder names the window, not the frequency, so every analog voice on air in the window counts; one without carrier evidence, or with voice history, keeps the hop and is the one reported. Width is no exception: a voice keying up 6 to 10 kHz from a steady line takes the line into its track, which then reads wider, but noise, a merged neighbour or drift widen a carrier too, so a frequency with carrier evidence gets at most L for a recording and never the voice hold, on every visit, the one that earned the evidence included.

**Verified voice history** lifts that cap: once the recorder records a voiced, classed session on a frequency (classed `analog-fm`, passed the voice gate in a file the store admitted; a session voiced but never admitted, with no discovery to file it under or refused by the store, is no history; its answers name that session's frequency, voice on air at that moment or not, and the history goes to that frequency and to any track the sweep hears whose occupied band holds it), carrier evidence never caps that frequency, from that answer on.

So a repeater that earned carrier evidence (a kerchunk, a fade, its idle carrier) has its next ID recorded whole on the first catch, and so is a voice the recorder records beside a line with carrier evidence. A voice answer that names no recorded session is no history. The history lasts as long as the frequency is remembered, across visits and re-plans; forgetting the frequency (10 full visits of its hops in a row that miss it, or eviction past 256 frequencies per hop) clears it together with the carrier evidence, so a frequency heard again is unknown and follows the rules for one, and no carrier keeps an exemption across an absence.

The cost: on a frequency with carrier evidence and no voice history, a voice beside a steady line is held under the carrier rules until the recorder has voiced its session (about 2 s of its audio, judged 1 s late): landings before that leave at the dwell or at the carrier hold (one coarse sweep, at most 8 s), and its recording is never kept past L (about 18 to 26 s on the plans used). Measured through the whole scanner on 3 hops, a 20 s voice keyed 6 kHz from a line that already had carrier evidence was one file from its landing to its end; with the voice answers' frequency removed (bare answers, no history) it was cut into files of 4.8 s, and a 29 s ID after a repeater's idle carrier faded was four files of 4.8 s instead of one of 29.8 s.

A carrier the recorder records as voice gets the voice hold: the recorder's voice gate is the guard there): they stay under the carrier rules, so a carrier labelled analog voice is not held on every visit again (measured on 3 hops with a recorder that records analog voice on air plus a 2 s tail: a labelled carrier's hop takes 34 % of the time and every ID on another hop is heard to its end, a carrier flapping 3 s on / 0.5 s off 47 %; kept for its recording, 46 % with 2 of 3 ID ends missed, and 70 %). The `hold.maxHoldMs` bound and an abandoned confirm still leave at once.

So between two visits of a hop the scheduler spends at most one coarse sweep of dwells and its revisits, and holds of one coarse sweep each (plus up to 1.05 s to class a gap, and one confirm window of at most 12 s and the probe start where a confirm needs it). On top of that come at most one carrier hold (or a dwell listening 1 s more for a carrier's gap), an 8 s watch for each frequency not known, once per call whose start the sweep saw, its follow to 30 s of its run, at most 300 ms per visit for a qualification (on a hop with a candidate; the 28 s ID margins above leave room for it, which the tests of these numbers do not include since they feed accepted tracks), and at most 1 s per visit for a stale discard: right after a retune, energy at the baseband position of a track still open when the last hop was left reads as the old window's samples, unless a track that closed there explains its frequency, so those blocks are dropped and the visit listens that much longer.

A line that happens to sit at the same offset from its hop's centre costs this until it has a closed track of its own (measured: a first visit of 1275 ms instead of 250 ms, then 250 to 275 ms). Follows of voice on traffic, carrier holds and recording holds share L between two visits of any hop, and once a hop has waited L every hop gets a coarse visit. Decoded follows and holds for a voice recording are the exception: one costs up to `hold.maxHoldMs` (a decoded follow sets the lock once it reaches L or outlasts one coarse sweep; a voice hold sets it whenever it ends), and voice holds on different hops add up to (hops − 1) × `hold.maxHoldMs` (see Recording).

While a follow runs, the other hops are not visited at all. The scheduler does not peek at other hops during a follow: a peek costs a retune and a settle (about 1 s with a timer settle) and would cut the followed call.

What is shown, and on what: in simulation of 2 to 7 hops of 1.15 s (one carrier, one busy channel, one other call at most), every 28 s ID that starts after the job's first sweeps is detected while on air beside a QSO with real 1 to 3 s turnarounds on another hop (measured: detected at most 24.7 s after its start, on 3 hops), as long as the recorder keeps no hop for voice. With the analog voice recorder on (the default), an over held to its end can hide an ID on another hop: 12 of 152 missed on 3 hops and 1 of 152 on 7 hops on that scene (see Recording above).

With a second call also on air (8 to 20 s calls on a third hop), about 0.1 % of IDs can be missed: 2 of 1635 over 900 s on 3, 5 and 7 hops with 40 seeds each, where one confirm probe per visit missed none. This is an accepted current limit: a hop whose follows spent L is still revisited for probes, and those probe holds are not counted against L, so an ID can start and end while its hop waits. Beside such a QSO, the time an ID is heard is not bounded by one confirm probe per visit (the QSO's follows take that time; measured from 2.25 s on 3 hops), and its end is not guaranteed.

A decoded call on another hop can still hide a 28 s ID for up to `hold.maxHoldMs`. Nor is a 28 s call guaranteed during a job's first sweeps, while the 8 s watches run: the first sweep costs about 9.05 s more per frequency not known on air at the job start, linearly (60 such carriers, one per hop of a 60-hop plan: 549 s instead of 69 s; later sweeps 77 s).

#### Gain per band

A hop with no job gain (`tuner.gainTenthsDb`) takes the gain of the per-band gain table entry holding its centre (`tuner.bandGain`; by default 37.2 dB in the 868 and 915 MHz ISM bands, your own gain elsewhere). A later hop outside the bands, the lease release, and crash recovery give your exact gain mode and gain back; an AGC gain mode is restored after the gain, so the tuner ends in AGC. When your own write (a retune, a sample rate) takes the tuner from the job, only your gain mode and gain go back, at once, unless that write set the gain, gain mode or tuner gain index; after a relay client, they go back once control returns, unless the relay client set a gain, gain mode or tuner gain index.

While your gain or gain mode is unknown (right after a restart, before any gain write), hops write no band gain. Manual tuning, including a dwell you drive through the tuner API, never applies the table unless `tuner.bandGain.applyToMyTuning` is on. See [CORE-REFERENCE.md, Per-band gain](../CORE-REFERENCE.md#per-band-gain).

#### Sweep timing

Both examples cover 400 to 470 MHz at 2.048 Msps with 80% usable bandwidth.
A 30 ms marker run, a 5 ms PLL settle and three 50 ms blocks give 185 ms per
hop. A 1 s timer settle gives 1.15 s per hop.

For free spectrum, set `rasters: []` to avoid inheriting a channel grid.
The planner needs 58 hops, or 10.73 s per pass with markers and 66.7 s on
the timer, before revisits and holds.

The `uhf-land-mobile` channel grid takes 44 hops. Without revisits or holds,
a pass takes 8.14 s with markers or about 51 s on the timer. With markers, the default
revisit share of 0.3 and every revisit slot used, the scanner revisits one
hop after every three regular hops. That gives 58 or 59 visits per pass,
about 10.7 to 10.9 s without holds. Five hops with candidates added
about 1.25 s on the first pass and about 0.3 s once they rested.
Qualification can add up to 300 ms per visit under those assumptions.
Use `POST /api/scanner/plan` for the source's `sweepPeriodMs` and measured
settle when available.

#### Preview period and probability of intercept

The preview runs the sweep scheduler itself on the plan, on an empty band, with the source's recent occupancy as the revisit seed (the seed a new job starts with): `sweepPeriodMs` is the simulated period (dwells end on whole detection blocks; revisits only where the band was recently active), and a hop's detection POI is the chance that a `txDurationHintMs` transmission starting at a random time is on air for `minSurfaceBlocks` blocks (`N`) inside one of that hop's simulated listening spans, about `(D + d − 2NT) / P` for one visit of `d` listening per period `P`, and 0 when `D` or `d` is shorter than `NT`.

Holds on signals come on top of the simulated period. Decode POI also needs the transmission to stay on air for the confirm hold after the dwell ends: `(D − NT − confirm) / P` per visit, 0 when `D < NT + confirm`. The simulation is bounded: three sweeps after a warm-up sweep, taken as one repeating period (so a long `txDurationHintMs` costs nothing more), quiet blocks skipped in one step, and plans of more than 512 hops use the plain round-robin period (settle plus dwell per hop, no revisits) instead.

### Passive job

One per eligible source (`passive-<sourceId>`): in-window, all protocols, lowest priority. It is on by default and can be disabled per source at runtime. Live offset probes require `scanner.passive.offsetProbes: true`. Evidence from running decoders and eligible replay trials is independent of that switch. On hosts where passive scanning costs more than 25 % of a core in CPU time (a Pi 4), passive switches itself off and the status says why (`engines[].passive.reasonCode` as a closed code, `disabledReason` with the figure). The limit is `scanner.passive.maxEngineUtilization` (config only, 0.05 to 1, absent = 0.25). The guard first judges 60 s after the engine opened, then every 5 min, each time over the window since its previous check (not the engine's whole life).

- **Passive alone on the engine** (a headless receiver): the whole engine cost is judged against the limit (`engine-cpu N % of a core`).
- **Engine shared with the waterfall or another job**: only what passive adds is judged. The guard pauses passive for one minute to measure the engine without it (status `measuring baseline`, at most once per 30 min), then judges the difference against the limit (`passive-cpu N % of a core`). A shared engine at 95 % of a core or more is saturated and passive is switched off at once (`engine-cpu`). These are CPU time: a worker starved by other work on the host never reaches 95 %, because that is the host's cost and not passive's. The baseline is measured again when the waterfall or another job joins or leaves, the engine's worker restarts, or it is 30 min old.
- **Coming back**: a disabled source whose engine (without passive) runs at or below 80 % of the limit comes back; one disabled because passive itself was measured as the cost waits for the next 15 min trial instead; with the waterfall still open, passive is tried again every 15 min for one minute and stays on if its own cost is within the limit. A disabled source whose engine closed is put on probation after 15 min: passive is re-enabled and the next engine open is judged again.

## Jobs

`POST /api/scanner/jobs` takes a `ScanJobSpec`. Every field is optional; the normalised spec (`job.spec`) carries a `provenance` per field: `operator` (set in the spec), `bandplan`, `measured`, `config` (an explicit setting, today only `fftSize`) or `default`.

| Field              | Default                                                  | Meaning                                                                                                                                    |
| ------------------ | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `name`             | none                                                     | Label                                                                                                                                      |
| `sourceId`         | the default source                                       | Source to scan                                                                                                                             |
| `mode`             | `auto`                                                   | `in-window`, `sweep`, or `auto` (in-window when the scope fits the current window)                                                         |
| `kind`             | `discover`                                               | `monitor` is rejected at creation. Use `/identify` for `identify`.                                                             |
| `ranges`           | the current window                                       | `[{startHz, endHz, rasters?, obwHz?, protocols?, enabled?, name?, dwellMs?, sensitivity?}]`, see [Per-range settings](#per-range-settings) |
| `bandplans`        | none                                                     | Built-in bandplan ids, expanded into ranges                                                                                                |
| `exclusions`       | none                                                     | `[{startHz, endHz, reason?}]`                                                                                                              |
| `protocols`        | covering ranges per frequency, else all                  | Priors for classification and the protocols to confirm                                                                                     |
| `sensitivity`      | `scanner.detection.sensitivity` (`normal`)               | Preset, see [Presets and bandplans](#presets-and-bandplans)                                                                                |
| `thresholdDb`      | adaptive (CFAR)                                          | Fixed detection threshold over the floor, 0–40 dB                                                                                          |
| `fftSize`          | `auto` (by sample rate)                                  | 512–16384, power of two                                                                                                                    |
| `integrationMs`    | 50 (100 with `high`)                                     | Detection block length                                                                                                                     |
| `dwellMs`          | settle + (`minSurfaceBlocks` + 1) blocks                 | Sweep dwell per hop                                                                                                                        |
| `settleMs`         | marker run + `pllSettleMs`, or measured/configured timer | Sweep settle per hop                                                                                                                       |
| `hold`             | `{policy: "hold", maxHoldMs: 60000, hangMs: 2000}`       | `hold`, `confirm` or `never`; `confirmHoldMs` per class (1.5–10 s)                                                                         |
| `revisit`          | `{share: 0.3, maxIntervalMs: null}`                      | Share of revisits in a sweep                                                                                                               |
| `record`           | `{voice: true, analog: true, data: true}`                | What to record                                                                                                                             |
| `evidence`         | `{psd: true, iq: false}`                                 | Evidence to keep per discovery                                                                                                             |
| `tuner`            | unchanged                                                | Sweep only: `sampleRateHz`, `gainTenthsDb`, `agc`, `overload: flag \| reduce-gain`                                                         |
| `stop`             | none                                                     | `afterSweeps`, `afterMs` (≥ 1000), `onFirstDecoded`                                                                                        |
| `priority`         | 50                                                       | 0–100, among scanner jobs only                                                                                                             |
| `takeover`         | `false`                                                  | Consent to disturb other consumers (sweep)                                                                                                 |
| `resume`           | `{autoAfterIdleMs: 60000, onBoot: false}`                | Auto-resume after preemption; resume after a core restart                                                                                  |
| `txDurationHintMs` | 5000                                                     | Transmission length used for the probability-of-intercept warnings                                                                         |
| `capture`          | `{enabled: false}`                                       | Burst IQ capture, see [Burst IQ capture](#burst-iq-capture-fixtures)                                                                       |
| `signalsOnly`      | `false`                                                  | Discover jobs: skip this job's own decoder probes, see [Signals only](#signals-only)                                                       |
| `skipDecodedElsewhere` | `false` | Skip channels covered by running decoders in a sweep |
| `skipBandPlanSkips` | `false` | Apply skips from the resolved band plan in a sweep |

The API converts two § 5.1 shorthands before planning: a range's `spacingHz` with optional `firstChannelHz` (default `startHz + spacingHz / 2`) becomes one raster, and an exclusion `{frequencyHz, widthHz}` becomes `{startHz, endHz}` centred on the frequency.

### Per-range settings

Each range can carry its own settings; a range without them behaves as before.

- `enabled: false` keeps the range in the job (same position, same fields) but skips it: it is not swept, masked or used to pick protocols. A job needs at least one enabled range (`range-empty` otherwise).
- `name` labels the range (1 to 100 characters).
- `dwellMs` lengthens or shortens the dwell of the hops that overlap the range. A hop that overlaps several enabled ranges uses the longest of their dwells (a range without one counts at the job's `dwellMs`); the plan shows it as `hop.dwellMs`, and the sweep period adds up the hop dwells. The preview's probability of intercept (detection and decode) for such a hop uses its own dwell; hops without one use the job's `dwellMs`.
- `sensitivity` (`low`, `normal`, `high`) sets the detector's false-alarm target inside the range. Integration time stays job-wide, set by the job's `sensitivity`.

### Editing a running job's ranges

`PATCH /api/scanner/jobs/:id` with `ranges` edits a job while it runs. Send back the job's whole `spec.ranges` list (operator ranges first, then bandplan ranges) with the changes; the count and order must match. You can switch ranges on and off and change their `protocols`, `name`, `dwellMs` and `sensitivity`; leaving one of these out of a range clears it. Edges, channel spacing (`rasters`), `obwHz` and the bandplan a range came from are fixed while the job exists: changing them answers 400 `SCANNER_PLAN_INVALID` with a `range-locked` issue naming the range and the fields.

Stop the job and create a new one to change them. The hop plan changes at the next hop; masks, protocol matching and probes follow as soon as the PATCH returns. Edits are saved with the job, survive a restart, and are kept by later patches of other keys. If the job's band plan changes under it, an edit applies only to the range it was made for (same position and edges); edits that no longer match are dropped once, with a `range-locked` warning in that PATCH's answer, and never block a PATCH.

A `ranges` PATCH whose own edit would no longer land because the band plan changed since the job was read is refused instead (`range-locked`, `reason: "range-plan-changed"`), leaving the job unchanged; read the job again and resend. Before SF1 a `ranges` key in a PATCH was ignored; a client that sends its create body back now gets `range-locked`, so leave `ranges` out unless you mean to edit them.

### Signals only

`signalsOnly: true` makes a discover job find and classify signals without starting decoder trials of its own: no confirm or follow probes. Detection, classification, discoveries, evidence and burst captures work as usual, and identities decoded by configured (ambient) decoders or by other jobs on the same frequency are still attached. A signals-only job never widens the protocols other jobs probe. Use it to map activity without spending CPU on decoders. Preview flags `signals-only-unsupported` for a monitor. Job creation rejects all monitors with `SCANNER_MONITOR_UNAVAILABLE`. It can be switched on and off with a PATCH, effective as soon as the PATCH returns; a probe already holding a signal finishes its hold.

### Example jobs

Preview each body before starting it. The second consents to a takeover.

1. DMR in PMR446, with the receiver already covering the range: `{ "mode": "in-window", "ranges": [{"startHz":446000000,"endHz":446200000}], "protocols": ["dmr"] }`.
2. EU 400–470 MHz sweep with takeover and recording: `{ "mode": "sweep", "bandplans": ["pmr446","uhf-land-mobile"], "takeover": true, "record": {"voice": true} }`.
3. Move there and watch for ten minutes (check the hop count in the preview): `{ "mode": "sweep", "ranges": [{"startHz":145750000,"endHz":145850000}], "stop": {"afterMs": 600000} }`.

### Lifecycle

```
pending ─► starting ─► running ⇄ holding
               │           │  ▲
               │           ▼  │
               │         paused(reason) ──► running (resume / auto-resume)
               ▼           │
   failed ◄── any non-terminal ──► cancelled        running/holding ──► completed (stop condition)
```

`completed`, `cancelled` (reason `source-paused` when a paused receiver feed ended an identify job) and `failed` (`source-removed`, `tuner-unavailable`, `invalid`) are terminal; only terminal jobs can be deleted. Pause reasons:

- `operator`: `POST …/pause` stops the probes. The sweep keeps the tuner and decoder hold until you tune, a relay takes control or a higher-priority sweep takes over. It stays paused until you resume it, even if the takeover fails. If the scanner refuses your resume request, the pause survives a restart even with `resume.onBoot` enabled.
- `preempted-operator`: a REST tuner write (`origin: "rest"`) took the lease from the sweep. The sweep skips its usual end-of-job restore. Any REST write preempting applies to the individual routes: `POST /api/tuner/:sourceId/tune` refuses with 409 unless `preempt` is true.
- `preempted-relay`: an SDR++ relay client took control (`control-mode-changed` → `external`).
- `preempted-job`: a higher-priority sweep took the lease and kept its original snapshot. The waiting sweep releases its decoder hold once the new sweep has its own. It can resume as soon as the tuner is free, even with `autoAfterIdleMs: null`.
- `source-down`: the source disconnected; the job resumes on the next payload with a new epoch (a sweep on a feed paused by hand and resumed plainly moves to `resumed-without-retune` instead). A job caught in other work when the source returns, whose dropout applies only afterwards, carries on the same way.
- `resumed-without-retune`: the receiver feed was paused and then resumed plainly (without restoring its tuning; another client such as SDR++ may be using the receiver). A sweep that would otherwise take the tuner on its own gets this reason too: one paused by the feed, one waiting to auto-resume (`preempted-operator`, `preempted-relay`, `preempted-job`) and one due to resume after a restart (`resume.onBoot`); `paused(operator)` keeps its reason, and in-window and passive jobs resume as usual.

  The sweep writes no tuning and does not hop; one paused by the feed keeps the lease (so no waiting job takes the tuner and hops instead); each releases its decoder hold, so the source's decoders run on whatever the receiver is tuned to. It never resumes on its own, also across a restart; `resume` (Resume scan) retunes to its current hop. Its hops then run without a band gain (a job gain is still written), and nothing is restored when it ends (the pre-pause tuning and the gain saved before a band gain are forgotten).

  An operator or relay write, or another job taking the lease, meanwhile drops the lease without changing the reason: when that job ends, the sweep stays held.
- `core-restart`: the job was running or waiting after preemption when the core stopped. It resumes automatically only with `resume.onBoot` (passive jobs always do).
- `resume-blocked`: auto-resume found more to disturb than was consented, or the sweep reconnected without a usable hop. It stays blocked across a restart, even with `resume.onBoot`, and its first resume after one asks for consent again.

Your next manual tune or a relay takeover cancels any older queued resume and stops the scanner from restoring the previous frequency over your tuning. A lockout edit before a hop is sent makes the scanner check the new plan first.

When a sweep ends, the highest-priority waiter with a usable plan goes first. A sweep that needs new consent or has no usable hop stays paused while the next waiter gets a turn. If none can run, the decoders are released. A sweep that reconnects without a usable hop gives up the tuner too. If an edit gives a waiting sweep a usable hop again, it can take a free tuner immediately unless you or a relay have taken control since it started waiting.

If the current sample rate leaves a sweep without a usable hop or requires too many hops, the scanner stops retrying it on every idle tick. It checks again after a rate change, a plan edit, a change to the DC guard or a receiver reconnect, and otherwise once every five minutes while the tuner is free. If the plan still does not fit, the check leaves the tuner and decoders alone. The usual idle and consent rules still apply.

If you tune or a relay takes control, cancelling the higher-priority sweep leaves its waiters paused. Each can return after its own idle interval or by explicit `resume`. With `autoAfterIdleMs: null`, only explicit resume brings it back during this run of the core. After a restart, `resume.onBoot: true` can start it again when data arrives, even with the idle timer disabled.

A sweep in `paused(resume-blocked)` does not stop another sweep of the same source from returning: it has no lease and no automatic return to interrupt. A sweep that took over while another held the tuner did not name the decoders suspended at that moment. If you tune by hand and they run again, that sweep goes to `paused(resume-blocked)` at the end of its idle interval. With equal idle intervals the waiting sweep then returns after its own consent check. With a shorter one it is checked first, still counts the other sweep and is blocked too.

Once relay control ends and the tuner has been idle for `resume.autoAfterIdleMs` (60 s by default), the job re-checks its impact. If it is not larger than what was consented, it re-takes the lease and resumes at the same hop; otherwise it goes to `paused(resume-blocked)` and `resume` asks for `takeover: true` only while that impact remains. An explicit `resume` from `paused(preempted-*)` arbitrates at once; `takeover` is not required (sending it records the current impact as consented for later auto-resumes). It answers 409 `SCANNER_SOURCE_BUSY` while another job holds the lease or a better waiter exists.

Automatic resume from `preempted-operator` or `preempted-relay` is held by active identify trials on that source and, when an `OperatorActivityPort` is injected, by operator audio or recording. The default composition injects live audio only: it counts while a client listens through a gating squelch (manual threshold below 0, or auto) on the job's source; recording activity is not reported yet. Audio adds a 3-second hang; the full idle interval starts after activity/hang ends.

Job REST and `scanner:job` views expose `resumeAt` (ISO deadline or null) and `resumeHeldBy` (`audio`, `identify`, `recording`, or null). An elapsed `resumeAt` reads as the time it was first seen elapsed and stays fixed while resume is pending. A sweep in `preempted-job` ignores these activity holds for both immediate return and timed resume. It can resume while you are still listening. Without an operator port, no external audio/recording activity is inferred. `POST …/pause` on `paused(preempted-*)` means **Stay here**: it becomes `paused(operator)` without acquiring the lease and remains explicitly paused across restart, even with `onBoot` set.

A job in `paused(preempted-job)` shows `preemptedBy: { jobId, name }`, the job that holds its tuner now (`name` null when that job has none). It is absent in every other state and when no job holds the lease, and the paused job's `scanner:job` event is sent again when the holder changes.

When job-level `protocols` is omitted, runtime probes and preview use the union of the enabled ranges covering that signal/hop. A neighbouring range's DMR preference does not apply to a Marine VHF signal. Explicit job-level protocols, including an explicit empty list (all), override range preferences.

Explicit `resume` in the other cases:

- `paused(operator)` with the lease: resumes at the same hop.
- `paused(operator)` after a tuner write, relay or another sweep took the lease: re-acquires it. With a grown impact and no `takeover` it answers 409 `SCANNER_TAKEOVER_REQUIRED` (the job stays paused); while a job of equal or higher priority holds the lease it answers 409 `SCANNER_SOURCE_BUSY` and moves to `paused(resume-blocked)` (taking the lease from a lower-priority job needs consent like a takeover).
- `paused(resumed-without-retune)`: re-holds the decoders and retunes to the current hop; without the lease it re-acquires it as from `paused(operator)`.
- `paused(core-restart)`: re-acquires the lease, re-opens the engine and restarts the sweep from its first hop.
- Any paused reason while the source sends no data: 409 `SCANNER_SOURCE_DOWN`, and the job keeps its reason (`SOURCE_PAUSED` first on a feed paused by hand). No automatic resume runs without data. Once data returns `source-down` continues, a preempted job with `autoAfterIdleMs` resumes after its idle time, a waiter can take a lease freed meanwhile if no operator or relay took over, and `core-restart` with a pending `onBoot` restarts; the others take another `resume`. The `message` says which.

Every 409 `SCANNER_SOURCE_BUSY` carries `details.reason`: `releasing`, `recovery-pending` and `holder-starting` clear by themselves (retry); `relay` and `held` last until the relay or the holding job lets go.

### Takeover and impact

A sweep that would disturb something answers 409 `SCANNER_TAKEOVER_REQUIRED` with `details.impact`: `liveAudioClients`, `digitalVoiceListeners`, `runningDecoders`, `pinnedDecoders` (started by hand), `scannerJobs` (other non-passive jobs on the source) and `unrestorable` tuner fields. Resending with `takeover: true` consents. Decoders on the source are held (`suspension.reasonCode: "tuner-scanning"`) for the whole sweep and resume afterwards; a manual start of a held decoder answers 409 `SOURCE_HELD_BY_SCANNER`.

Live-audio listeners hear the sweep. Relay clients (SDR++) holding the tuner make sweeps impossible (`SCANNER_SOURCE_BUSY`). A paused receiver feed (`POST /api/sources/:id/pause`) takes no new job, identify request or job resume (409 `SOURCE_PAUSED`); jobs running or still starting at the pause wait in `paused` with reason `source-down` (a starting job is not failed, unlike a dropout during startup). A restore resume (`restoreTuning: true`, Resume at …) continues them, where the usual reconnect recovery restores a lease's tuning and band gain; a plain resume writes no tuning and leaves a waiting sweep in `paused(resumed-without-retune)` until you resume it. Identify jobs do not wait: they end `cancelled(source-paused)`.

### Tuner restore

On release the scanner restores only fields the sweep changed and whose
previous values it knows. It lists unknown fields as `unrestorable`. If a
write fails (for example after a disconnect or a partial first retune),
recovery retries on the first data after reconnect, even if the job was deleted.

A manual tune or live relay takeover supersedes an in-progress restore and
cancels pending recovery. A relay already present before the first payload
defers boot recovery until it releases control. After a crash the first data
triggers recovery, unless a new lease took over the snapshot. Its holder then
restores the settings on release.

The spectrum engine uses the lease holder's FFT size, integration and threshold.
It returns to defaults when no sweep holds the source. On shutdown the scanner
has up to 2 s to restore tuning before decoders, channelizer, fanout and sources stop.

## Presets and bandplans

Stored band plans use a writer lock in the state directory. After an unclean stop it is reclaimed automatically ([After a crash or power cut](../DOCKER-SETUP.md#after-a-crash-or-power-cut)); a lock held by another live core is never taken.

`GET /api/scanner/bandplans` lists the effective plans. Under the default band-plan stack these are the built-in plans for the effective region (`region` config; EU, or US/CA → US; other regions get the `all` plans plus their own APRS channel):

| Id                       | Region | Range (MHz)       | Rasters               | OBW classes (kHz) | Protocols                             |
| ------------------------ | ------ | ----------------- | --------------------- | ----------------- | ------------------------------------- |
| `airband` | EU | 118–137 | 25 and 25/3 kHz | none | analog-am |
| `cb` | EU | 26.965–27.405 | 40 channels in six 10 kHz runs | none | analog-am, analog-fm |
| `ism-169` | EU | 169.4–169.475 | none | none | ism |
| `pager-fr` | EU | 466.025–466.230 and 446.5325 | 12.5 kHz | 12 | pocsag |
| `pmr446`                 | EU     | 446.0–446.2       | 12.5 and 6.25 kHz     | 9, 11             | analog-fm, dmr, dpmr                  |
| `dpmr446`                | EU     | 446.0–446.2       | 6.25 kHz              | 4.5               | dpmr, nxdn48                          |
| `uhf-land-mobile`        | all    | 400–470           | 12.5 and 6.25 kHz     | 9, 11, 4.5        | dmr, analog-fm, p25p1, nxdn48, nxdn96 |
| `vhf-land-mobile`        | all    | 136–174           | 12.5 and 6.25 kHz     | 9, 11, 4.5        | as UHF, plus pocsag                   |
| `amateur-2m`             | EU/US  | 144–146 / 144–148 | 12.5 / 15 and 20 kHz  | 11, 16            | analog-fm, aprs, dstar, dmr, ysf      |
| `amateur-70cm`           | EU/US  | 430–440 / 420–450 | 12.5 and 25 kHz       | 9, 11, 16         | analog-fm, dstar, dmr, ysf, p25p1     |
| `aprs`                   | EU/US  | 144.800 / 144.390 | one channel           | 16                | aprs                                  |
| `aprs`                   | AU/NZ  | 145.175 / 144.575 | one channel           | 16                | aprs                                  |
| `aprs`                   | JP/CN  | 144.660 / 144.640 | one channel           | 16                | aprs                                  |
| `land-mobile-700-base`   | US/CA  | 769–775           | 6.25 and 12.5 kHz     | 9, 11, 4.5        | dmr, p25p1, p25p2, nxdn48, nxdn96     |
| `land-mobile-700-mobile` | US/CA  | 799–805           | 6.25 and 12.5 kHz     | 9, 11, 4.5        | as 700 MHz base                       |
| `land-mobile-800-mobile` | US/CA  | 806–824           | 12.5 and 6.25 kHz     | 9, 11, 4.5        | as 700 MHz, plus analog-fm            |
| `land-mobile-800-base`   | US/CA  | 851–869           | 12.5 and 6.25 kHz     | 9, 11, 4.5        | as 800 MHz mobile                     |
| `land-mobile-900-mobile` | US/CA  | 896–901           | 12.5 and 6.25 kHz     | 9, 11, 4.5        | as 800 MHz mobile                     |
| `land-mobile-900-base`   | US/CA  | 935–940           | 12.5 and 6.25 kHz     | 9, 11, 4.5        | as 800 MHz mobile                     |
| `ism-433`                | EU     | 433.05–434.79     | none                  | none              | ism                                   |
| `ism-868`                | EU     | 863–870           | none                  | none              | ism                                   |
| `pager-vhf`              | all    | 137–174 (EU excludes 169.4–169.475) | 12.5 kHz              | 12                | pocsag, flex                          |
| `marine-vhf`             | all    | 156.0–162.0125    | 25 kHz (AIS excluded) | 16                | analog-fm                             |
| `adsb`                   | all    | 1089–1091         | none                  | none              | none (readsb decodes it)              |

The `adsb` band (1090 MHz ADS-B, every region) shows in the band view as an air band with
mode `raw` and the skip `Decoded elsewhere · readsb`: a sweep with `skipBandPlanSkips` leaves
1089 to 1091 MHz to readsb. It names no scan protocol, so it adds no identify priors or analog
trial there, and [decode-anchored ADS-B](#decode-anchored-ads-b) works as before.

Inside that window (1 089 000 000 to 1 091 000 000 Hz, both ends included) only readsb is
eligible. An IQ capture there plans no replay trial for a known protocol, a protocol its track
shape suggests (a narrow FSK-looking signal included) or an analog trial: these are left out the
way a protocol with a prior of 0 is, not listed. readsb is still named and, as anywhere, listed
in the skipped trials (`no-probe-mode`) because it has no replay input. An Identify there with no
decode anchor runs no probe or analog trial; its only trial is readsb's ambient one when a
running readsb covers the target. A protocol the Identify names explicitly (Decode as) is listed
there as `unsupported` with reason `adsb-window` and never run, so the answer says why nothing
tried it. The rule applies when either the requested frequency or the
centre of the signal it resolves to (which may lie up to the target tolerance away, and is where
probes tune) is inside the window, so a request just outside the window for a signal centred
inside it runs only readsb too. An IQ capture whose own centre is inside the window is never
claimed or replayed by any Identify, even one just outside the window whose tolerance reaches it
(also after the Identify restarts on an epoch change), and an Identify inside the window requests
no capture. Outside the window, with both frequencies from 1 088 999 999 Hz down or
1 091 000 001 Hz up, the plans and the replay of captures centred outside are unchanged.

The band-plan stack under `/api/bandplans` (see [API.md](../API.md#band-plans))
selects which built-in plans the scanner uses: each enabled built-in pack, in
stack order, contributes its region's plans above, minus bands hidden with a
`hidden: true` edit; a plan id already contributed is not repeated. Imported
packs and operator bands do not add scanner plan IDs or change a built-in
range. With `skipBandPlanSkips: true`, effective skips from any enabled pack or
the operator layer can exclude parts of a sweep. If the skips would remove all
hops, none of them applies. See [plan exclusions](../API.md#post-apiscannerplan).
Job plan ids and the host ranges that operator ranges inherit
rasters from resolve against this list; a plan that is not in it is
`range-empty`. A change applies at the next job create, patch or preview; a
running sweep and a resumed job (explicit, automatic or after a restart) keep
the plans they were admitted with, while a patch re-checks the job's plan ids.
Identify priors follow the same list, so hiding a built-in band also drops its
identify priors. Until the
band-plan service opens, or if it fails, the scanner uses the built-in list.
Scan presets only produce job bodies: `GET /api/bandplans/presets/:presetId/job`
returns a `spec` that a client posts to `POST /api/scanner/jobs`; preset
`applicable` and `issues` are checked against the effective list.

Sensitivity presets: `low` (false-alarm target 0.25 /MHz/min, 50 ms blocks), `normal` (`detection.faTargetPerMhzMin`, 1.0, 50 ms), `high` (2.0, 100 ms).

## Settings

The `scanner:` section of [the default configuration](../../config/default.yaml) lists the main defaults. "Runtime" marks the keys `PATCH /api/scanner/settings` accepts; they are persisted in `settings.json` and win over the config file. `GET /api/scanner/settings` reports the provenance of exposed keys (`config`, `runtime`, `default`).

| Key                                                                                               | Default                               | Runtime |
| ------------------------------------------------------------------------------------------------- | ------------------------------------- | ------- |
| `enabled`                                                                                         | `true`                                |         |
| `channelTier.enabled`, `channelTier.minMs` (configuration only) | `false`, 500 | |
| `admission.enabled` (noise check for analog recordings) | `true` | |
| `passive.enabled`, `passive.offsetProbes`                                                         | `true`, `false`                       |         |
| `passive.maxEngineUtilization`                                                                    | absent (= 0.25)                       |         |
| passive per source (`passive.<sourceId>` in PATCH)                                                | `sources[i].scanner.passive` (`true`) | yes     |
| `cpuBudgetCores`                                                                                  | 1.0                                   | yes     |
| `cpuGuardPercent`                                                                                 | 90                                    |         |
| `maxProbes.offset`, `maxProbes.channel`                                                           | 1, 4                                  | yes     |
| `ringSeconds`                                                                                     | 3                                     |         |
| `detection.fftSize`                                                                               | `auto`                                |         |
| `detection.integrationMs`, `sensitivity`, `faTargetPerMhzMin`, `hysteresisDb`, `minSurfaceBlocks` | 50, `normal`, 1.0, 3, 2               | yes     |
| `detection.dcGuardHz`, `ppmMargin`, `clipFraction`                                                | 1500, 2, 0.001                        |         |
| `detection.shortIntegrationMs`, `overlap`                                                         | 5, 0                                  |         |
| `sweep.markers`, `markerTimeoutMs`, `pllSettleMs`                                                 | `true`, 2000, 5                       |         |
| `sweep.settleMs.local`, `.network`, `sweep.revisitShare`                                          | 300, 1000, 0.3                        |         |
| `hold.maxHoldMs`, `hangMs`, `preRollMs`                                                           | 60000, 2000, 300                      |         |
| `storage.dir`                                                                                     | `<stateDir>/scanner`                  |         |
| `storage.maxRecordingsMb`, `maxEvidenceMb`, `maxJournalMb`                                        | 512, 64, 64                           | yes     |
| `storage.maxAgeDays`, `discoveryMaxAgeDays`, `minFreeDiskMb`, `maxDiscoveries`                    | 30, 180, 2048, 10000                  | yes     |
| `storage.maxCapturesMb`                                                                           | 256                                   | yes     |
| `ws.maxMessagesPerSecond`, `spectrumHz`, `spectrumBins`                                           | 10, 10, 512                           | yes     |
| `ws.spectrumSummaryBins`, `spectrumMaxProfiles`                                                   | 2048, 4                               |         |
| `ws.spectrumBinsCap` (`auto`, 2048, 4096, 8192)                                                   | absent (= `auto`)                     |         |
| `iqCapture.enabled`, `maxTotalMb`, `maxCaptureMs`, `preRollMs`, `binaryPath` (protected) | `true`, 256, 4000, 500, `wavekit-iqcap` | |
| `iqCapture.allowLegacy` (reserved, no effect) | `false` | |

Env overrides: `WAVEKIT_SCANNER__CPU_BUDGET_CORES=0.5`, `WAVEKIT_SCANNER__PASSIVE__ENABLED=false`. Per source: `sources[i].scanner: { role: shared | dedicated, passive: true }`; dedicated receivers never get unsourced decoders. Example PATCH: `{"passive": {"rtl": false}, "maxProbes": {"offset": 0}}`.

## Discoveries, evidence and storage

One discovery per emitter: same frequency key, protocol family and identity. Two DMR networks on one channel are two discoveries, cross-linked as co-channel. A split needs real evidence on both sides: a digital-voice sync hint (a dsd-fme decode with no checked content of any kind: no identity, no verified DMR talkgroup and source, no talkgroup and no encryption flag) names no family for this, so an analog repeater that dsd-fme once heard as a false sync keeps every voiced transmission on its one discovery, and such a hint on a voiced transmission moves nothing either.

A decode with checked content does count: DMR voice whose talkgroup and source were verified but whose colour code was not read still names the digital family, so an analog over with a tone on that channel splits off it. An observation surfaces after its channel gate passes, or after an accepted identity decode places a short burst. Observations are kept per transmission with signal statistics and the decode evidence.

### Detection quality: admission, association and data bursts

Track snapshots include updates at blocks 2, 5 and 20, then the existing periodic cadence. The block-5 class can make a visit hold earlier, by design; dwell settings and acceptance gates are unchanged. A visit waits for a candidate's gate answer and for that class within a bound, see [Qualification](#sweep).

A discovery means something transmitted there. These rules keep intermod products, noise and pager bursts out of the list and keep one emitter on one record. Full rules, fixtures and measurements: [detection quality spec](../specs/detection-quality/requirements.md).

#### Admission

An observation that no decode proves creates a discovery only with evidence of a signal:

- a channel SNR of at least 18 dB, or at least 25 dB when the front end was overloaded (`overload` flag; intermod products of a clipping carrier stay below it);
- otherwise (not overloaded, under 18 dB) it is held as pending, not stored or shown. It is promoted when a later sighting reaches 18 dB, or when 3 distinct observations within 10 min of the first have a median SNR of at least 15 dB. Overloaded weak sightings never enter pending;
- a signal that stays on is promoted by duration: one sighting whose channel SNR has a median of at least 12 dB over at least 3 s, with no reading under 9 dB and no gap over 2.5 s between readings, creates a discovery. This is how a broadcast FM station or a steady carrier at 10 to 17 dB gets a record, since it is one long sighting rather than several short ones. Noise does not stay at 12 dB for 3 s;
- a TDMA carrier (class `tdma-ms`, DMR-like) keys only about half the time, so its channel SNR reads about 3 dB under its real level: its readings count 3 dB higher (10 · log10(1 / 0.5) = 3.01 dB) toward that 12 dB median. A reading under 9 dB still ends its run, so in practice a `tdma-ms` sighting that stays at 9 dB or more for 3 s gets a record: a 10 dB DMR carrier (readings 9 to 12 dB) does, a 6 dB one (readings 6 to 8 dB) does not;
- push-to-talk use adds up: when separate transmissions on one channel (for example 2 to 10 s airband overs) each last past their first second, their airtime is pooled for 60 s, and the channel gets a record once the pooled airtime reaches 3 s with a median of at least 12 dB. Adjacent 8.33 kHz channels pool separately, and any new record on the channel, however it was created, clears its pooled airtime;
- a short burst (under 1 s) needs its own signal level, not just its strongest channel reading, to reach 15 dB before it creates a record at once; a weaker one waits for more sightings like any weak signal, so a single weak data burst does not leave a one-sighting record;
- the detector looks at 95 % of the tuned span (±486.4 kHz at 1.024 Msps), but signals beyond the usable 80 % (±409.6 kHz) are flagged `edge` on their observations: such a signal passes the same channel gate, needs its own signal level at 15 dB to create a record at once however long it lasts, shows as class `unknown`, and is never held to confirm, IQ-captured, burst-captured by a capture job, given PSD evidence or given an automatic analog trial there. An IQ or burst capture whose signal turns `edge` after it started is discarded, never replayed or kept (a replay already running then has its result dropped: no identity, no trial memory) (probes and analog trials keep their whole channel inside the usable 80 %). Retune to put it inside the 80 % to identify it;
- a signal is judged in a bandwidth that matches its own width: a signal wider than one channel by its strongest channel, and a narrow carrier by its own few kHz rather than diluted across a whole 8.33 or 25 kHz channel;
- an observation with a missing or non-finite centre or SNR is dropped;
- a receiver spur that moves with the tuner is flagged, never deleted. A steady narrow line (a carrier line: at most 4 FFT bins wide at -20 dB, not a narrow-digital flat top; over 4 blocks and on at least 90 % of the time, so keyed, bursty or modulated signals never are) is a receiver spur at an offset from the tuned centre when, within the last 10 min and at one sample rate, it was seen at that offset (within 1.2 kHz, widths within a factor of 1.5, each counted as at least 3 kHz) from at least 3 distinct tuned centres (at least 12.5 kHz apart; a sweep revisiting its hops keeps the evidence fresh but each centre counts once), and nothing contradicts it: no line at that offset had evidence of a signal or read as not steady, no such line's frequency was seen from another centre whose usable window (the usable 80 %, more than 12.5 kHz from its centre) covered it (one frequency seen from two centres is a real transmitter), and no stay of at least 3 s whose usable window covered the offset saw nothing there.

  The windows need not overlap, so a sweep whose hops tile the band (for example 3 hops 785 kHz apart at 1.024 Msps) qualifies at its third hop; two centres never do, since two real transmitters can sit at one offset from two centres. A flat line exactly 3 FFT bins wide at -20 dB and at -6 dB is ambiguous (a tone on a bin centre whose neighbours noise lifted, or a narrow-digital flat top such as dPMR or NXDN48 read the same way): it is no carrier (narrow digital keeps its trials), and as a sighting it counts neither for nor against a spur.

  The spectrum engine's own spur lines count as such sightings 2 s into each stay, but only the lines that mask now: verified (see the next rule), quiet and not on a confirmed signal; a line still unverified is tracked like any signal and is no sighting. Once a line is verified, the records it left before its mask are flagged too. Those 2 s run on the stay's clock, which also advances through blocks lost to a gap, overload or blanking; the engine demotes a spur line only after 1.5 s of off time in observed blocks, so a mask line left over from before a retune could count once if most of those 2 s were unobserved (a known limit).

  Flagging marks the records that were only that line (`receiverSpur` on the discovery, with the offset, sample rate, centre count and time): the list hides them unless asked (`includeReceiverSpurs=true`, see [API.md](../API.md#get-apiscannerdiscoveries)), and nothing is deleted. A record is flagged only when the scanner saw its whole history in this run (or it was restored with a saved flag, below): one restored after a restart without a flag, one joined by an observation without its tuned centre, one created by such an observation that did not read as the same steady line until its tuned centre came, one that ever measured something other than a steady line, or one that absorbed another in a merge is never flagged, nor is one that ever had a decode, identity, proof, recording or IQ evidence, operator label, note, Ignore or Keep, or a kept recording, even if that was later removed; a flagged record that gets any of these is unflagged for good.

  Flagged records are left out of the per-job discovery counts too. A learned offset expires 10 min after it was last proven (its flags lift with it: a flag stands only while its offset is learned), and is revoked at once (no spur there for 10 min, its flags lifted) on contradicting evidence: a sighting at it is decoded or proven or is not a steady narrow line, one frequency at that offset is seen from two centres, or a stay of at least 3 s whose usable window covered the offset ends (the tuner moves on) having seen nothing there.

  Every flag set or lifted is published as a discovery update, including one a read finds no longer standing. Flags are saved with their records: after a restart (learned offsets start empty) a saved flag stays set, the record hidden, and holds if the same offset (same source and sample rate) is learned again within 10 min; otherwise it lifts then. Until its offset is learned again such a restored flag is unverified: the record carries `possibleSpur: { reason: "restored" }` and where the web app's scanner drawer shows such a record (its list hides them by default) its row says "Possible spur (unverified)" where a verified flag says "Receiver spur", on the row's second line; once the offset is learned again the field goes, published as a discovery update.

  A record once shown to be more than a spur (any of the above while flagged) is saved as such and never flagged again, across restarts. The scanner keeps up to 512 records per source whose history it saw; one dropped past that bound is never flagged, and a warning is logged the first time it happens.
- the engine hides a receiver line from tracking (a spur mask) only once it is verified. Lines come from the slow learner (the same baseband bins on 95 % of 10 min from 3 centres), the fast path (a narrow line on 95 % of 30 s, and a comb of 3 or more equally spaced lines) and the saved engine state; none of them masks on its own. A line masks while (1) its level in a 12.5 kHz slot centred on it stays under 6 dB over the floor, the channel gate's pass level (real receiver lines read at most +3.5 dB), so a carrier or voice the gate would pass is never learned; a neighbour on air within that slot only delays verifying a line, never verifies it.

  Once verified, a mask lifts only while the line's own bins (its learned bins, or a fast-path line's bins and one bin of skirt either side) are loud: the power over the floor on those bins alone would put a 12.5 kHz slot at 6 dB, about a 16 dB carrier in one 1 kHz bin, and that energy stays confined to them: a narrow carrier sitting on the line lifts it while it is on air. Energy that spills past the line's bins does not: when the bins past them (as many as the line's own, on either side, after one guard bin) carry, per bin, at least a quarter (6 dB under) of the power over the floor the line's bins carry, and are loud enough on their own to put a 12.5 kHz slot at 6 dB, it belongs to a wider emission covering the line (a voice's FM band) or to a neighbour, and the mask holds.

  Such an emission is never hidden by the mask, since the tracker joins its pieces across a masked line into one track, and holding the mask keeps its track whole instead of letting the mask flicker. What lies only on a masked line and one bin of skirt either side is dropped, a short burst the same as a steady piece, so a voice's skirt spilling onto that skirt bin opens no track of its own. A short burst is judged by its block-average power, so one on a verified line stays hidden up to a higher peak than a steady carrier (about 21 dB per bin for 15 ms in a 50 ms block).

  A carrier beside a verified line therefore keeps the line hidden instead of turning it into a discovery of its own; (2) it was seen at the same baseband bin from 2 tuned centres at least 18 FFT bins apart (12.5 kHz plus the line's width and skirt: a real signal at a fixed frequency has left the line's bins between them), with no stay between them that saw the bin quiet and empty (a spur is under every centre), and with no real emission behind it: a centre does not count for a bin when the frequency that bin reads under it was seen steady under another centre at least 5 FFT bins away (the line's width plus 2), since such a signal moved with the frequency.

  Two steady real carriers exactly one hop apart therefore never confirm as one line, although each lands in the same baseband bin under its own hop (a 775.1 kHz hop is 775.1 bins at 1 kHz). A parked receiver therefore never masks a new line (one beside or partly over a known trusted line included: trust covers only the bins that were saved verified), and a sweep confirms one at its second hop; (3) it was seen within the last 10 min of that gain's observation.

  A line not confirmed within 10 min of being found, or unseen for 10 min, expires. Only verified lines are saved; after a restart every saved line starts unverified and masks nothing until it is confirmed again (saved files from older versions load unchanged), except lines this receiver verified before, saved as verified under a strong receiver key (an sdr-host unit id or a non-default dongle serial): those load verified, so a parked receiver masks them again at once, but they still lift, expire after 10 min unseen (counted from the restart until first seen) and stop at a stay that sees them quiet.

  Such a line is saved as verified again only once the engine has seen it since the restart (no quiet stay, within 10 min), and only on the bins it was seen on itself: a restart before the line is seen ends its trust at the following restart, and the line never widens from one restart to the next. An sdr-host unit id names the sdr-host install, not the dongle (see [SDR-HOST-SETUP.md](../SDR-HOST-SETUP.md)): after a dongle swap on the same sdr-host the new dongle loads the old dongle's verified lines, until a stay sees a line quiet or it goes 10 min of observation unseen (a loud carrier on one is still tracked); give the install a new id after a swap.

  If the core stops between moving state from before receiver namespaces into a key and its first save under that key, the next start can load those files as verified, but only files this version wrote with the verified mark; under a model-only key (no sdr-host, or a default serial such as 00000001), after a receiver change, from state adopted from before receiver namespaces or taken over from another key, and for any line saved without the verified mark (older files, a line not verified when saved) they load unverified and a parked receiver tracks them like any signal.

  A restored line not confirmed again within 10 min of wall-clock time after the restart is dropped, also when its gain is never used again. A strong receiver spur, one at or over the 6 dB slot level, is never masked this way at all: only the discovery store's flag for a spur that moves with the tuner (above) hides it. Until a line is verified the engine tracks it like any signal: a receiver comb seen from one centre shows as ordinary narrow tracks.

  After a retune the engine drops blocks that still show the old centre's tracks at their baseband bins, as stale samples of the old centre (up to 1 s); the bins of a receiver line it knows of at the retune under the old gain (a comb line or a learned, promoted or restored spur, verified or not; a provisional line only while its 12.5 kHz slot level is under the 6 dB gate level; never a line on a signal confirmed real) are left out of that check, since such a line sits at the same baseband bins under every centre, so an unverified comb or a weak line never costs the new centre its first second.

  Only a line's own bins and one bin either side are left out: an old track that reaches past them (a real emitter beside the line) still marks a block stale. A real carrier steady long enough to read as a provisional line (on 95 % of 30 s at one centre) is at or over the gate level, so its old-centre samples are still caught as stale; the price is that a strong receiver line not yet learned as a spur or comb can still cost a retune up to 1 s.

  A spur mask never covers a discovery whose content is confirmed real (decoded, an identity, a kept voice recording, a proof): its bins stay unmasked, and the engine counts each time a mask is suspended this way (the scanner logs `Spur mask suspended on a confirmed signal`);

A further rule for weak repeating transmitters is implemented but **off** (`DQ_REPEAT_ENABLED` in `src/core/scanner/detection-quality-contract.ts`): 3 distinct observations on one channel within 60 s, each with a local SNR of at least 6 dB and a channel SNR of at least 9 dB, their median at least 10 dB. On the synthetic full scene it adds 10 dB AFSK1200, OOK and LoRa and a 6 dB POCSAG burst with no false discovery. The synthetic noise scenes give no gate-passed sighting at all, so they cannot show how often real noise repeats on a channel. On recorded band captures the rule added about a fifth more records (wide, unidentified), and without ground truth they cannot be told apart from noise. It stays off until it is measured against real captures with a known answer.

#### Voice proof

A weak lone over on a fresh channel can stay under every rule above for its whole life, and the analog recorder writes nothing without a discovery. When such an over's recording finishes classed `analog-fm` and voiced (or a retune parked it), the recording asks for the discovery itself. The recorder asks only when the file would be kept on an unproven channel (not noise, not "not speech"), judged with the recording admission rule on even when `scanner.admission.enabled` is false (that setting keeps files, it never creates discoveries); a file shorter than 3 s is judged on its partial window from about 1.5 s (47 level frames), and one shorter than that is refused (`short`) unless it shows positive evidence of voice (its own or a decoded CTCSS or DCS tone, carrier quieting that reads like voice, or strong speech), so a very short over without such evidence may be lost.

It also asks only when no snapshot was flagged spur or IQ image, the file is not off raster, its intermod evidence does not tie it to another recorded signal heard at the same time, and no recorded signal at its IQ mirror (2 × tuned centre − frequency, within half its occupied bandwidth and at least 4 kHz) is 6 dB or more stronger. The scanner binds the observation's discovery when it already has one. Otherwise it checks that the observation (or, once the owner is no longer remembered, the newest observation that joined its recording) is still known on the same stream and tuning epoch, is classed `analog-fm` with no digital class or accepted decode, is not encrypted, is covered by a job that records analog (or by none), is off the DC pedestal of the session's tuning, and that the store is not restoring.

The proof skips only the SNR and duration rules (threshold, pending sightings, sustained run, airtime, repeats); the overload floor, local contrast, DC pedestal, spur, image and truncated flags, anchor holds, the gate and the job rules still apply, and a track at the band edge still needs its own SNR of at least 15 dB. It creates a plain record with no analog voice proof, so later files on the channel are judged as on any unproven channel.

A full store never evicts a discovery with a recording open to make room. Each refusal is logged with a closed reason (`Analog voice proof refused`, field `voiceProof`, listed in `VOICE_PROOF_REFUSALS`) and numbers only: `frequencyHz`, `durationMs` (the longest file asked for), `snrDb` (the session's strongest snapshot) and `localSnrDb` (its latest local SNR), each present only when known. The recorder's reasons are `artefact`, `noise`, `not-speech`, `short`, `off-raster`, `intermod`, `mirror` and `error`; the scanner's are `restoring`, `deleted`, `no-observation`, `epoch-changed`, `not-analog`, `digital`, `encrypted`, `not-allowed`, `tuning-unknown`, `dc-centred` and `flagged`; the store names the rule that refused: `sticky-flag` (a remembered spur, image or truncated flag), `anchor-hold` (a decode anchor holds the observation), `anchor-reach` (a proven channel anchor owns the channel), `no-jobs`, `gate`, `invalid` (no finite centre or SNR), `dc-pedestal`, `local-contrast` (local SNR under 6 dB), `overload-floor` (an overloaded reading under 25 dB), `edge` (a band-edge track under 15 dB) or `store-full`, and `store-refused` only when it names none.

A file whose proof is refused is still `discarded:no-discovery`. A later file of the same session asks again, and a file whose proved discovery was removed before its write began asks once more; a binding to a discovery the observation already had is counted as bound and not asked again per file. A discovery you deleted never comes back this way, even once the observations it was made from are no longer remembered. Some voiced files still get no proof: a file still without a discovery after 60 s of buffered audio is dropped (`buffer-full`) before it can be proved, and the store refuses an observation that no current job covers.

A proof made when a retune parked the recording stores the observation's end and end reason. The recorder diagnostics count proofs (`voiceProof`: created, bound, refused per reason). Decisions and kept-file lines of a proved session carry `discoveryVia: "voice-proof"`.

A decoded observation is admitted as before. The channel gate counts only blocks at least 3 dB over the floor toward its minimum on-time (300 ms, 100 ms for a burst). On airband, the gate measures 8.33 kHz channels, so an AM voice carrier is judged in its own channel and not diluted by a 25 kHz one (about 4.8 dB better). In a band plan range that lists AM (airband, CB), a carrier that shows speech sidebands (a -20 dB width of 6 to 12.5 kHz) gets the class `analog-am` (AM voice) and is tried with AM first, not labelled a steady carrier. A plain carrier is still a carrier, and a very weak AM carrier whose sidebands are lost in the noise still looks like one.

**Steady carriers are not voice.** A track is a `carrier` when it is at most 2 FFT bins wide at -6 dB, and also when it is a steady carrier line that drift, phase noise or a centre on a bin widens past that, longer than 4 blocks and on at least 90 % of the time (keyed CW at about half duty and data bursts are not). A carrier line is counted in bins of the track's own FFT (sample rate / FFT size: 1 000 Hz at 1.024 Msps, 1 171.875 Hz at 2.4 Msps), not in Hz: at most 4 bins at -20 dB (a pure tone reads 3 bins on a bin centre and 4 half a bin off), and by shape: at most 2 bins at -6 dB; or peaked with at most 3 bins at -6 dB; or flat but at most 2 bins at -6 dB and 3 bins at -20 dB.

Narrow digital voice (dPMR, NXDN48, about 4 kHz with a flat top) can read as narrow as 3 bins at -20 dB and at -6 dB, the widths of a 3-bin tone, so a flat line 3 bins wide at -6 dB keeps its digital trials (a tone that noise made read flat does too: when unsure, not a carrier), as does a line whose -6 dB width is not known; FM voice measures 7.5 kHz or more. A carrier strong enough to open an FM squelch produces an audio "transmission" with no voice in it; when the transmission's own observation measured a `carrier` within that 4-bin width (of its own FFT; 1 kHz bins when not known), such an NFM transmission or analog trial without a CTCSS tone or DCS code counts as carrier evidence (`carrier`, activity), not as an `analog-fm` candidate.

The observation decides, not the record's history: an FM over on a frequency that was a quiet carrier before still counts as voice. A tone still proves an FM transmitter, and AM rows are unchanged.

**Early analog classification.** A detection IQ capture of a track classed `analog-fm` ends once the track has been on for 2 s rather than at the 4 s capture limit, so the analog trial (tone and voice) answers while a long over is still on: a 28 s voice ID at 20 dB is identified about 3 s after it starts instead of 4.5 s (synthetic benchmark). The trial needs 0.75 s of audio for a tone; 2 s plus the 500 ms pre-roll leaves margin. Analog evidence from live audio (a listener on the channel) arrives when the transmission closes, or earlier, once, when its CTCSS tone or DCS code qualifies on 0.75 s of audio while it is still on; the close then adds nothing more.

If the store refuses that early row, the close records as usual. Known gap: the data-burst check runs on the close, so a data burst that carries a CTCSS tone and lasts past 0.75 s gets its early tone row as voice evidence, and that row stays.

**One signal, one segment.** Before signals become tracks, each spectrum block is cut into signals:

- at a dip of 6 dB or more below the peaks on both sides, when the dip also reaches the lower half of the weaker side's height above the noise floor (so the two tones of one FSK pager are not split);
- at the channel edges of the band plans that cover the tuned window, also while only the background (passive) scan runs; each band plan's channels apply inside its own range only;
- pieces that join without a 6 dB dip never cross a channel edge of the band plan's widest channel spacing (25 kHz on airband, 12.5 kHz on land mobile), so a crowded band splits into one signal per channel. The scanner normally groups peaks closer than 0.8 of a channel. It also groups a peak more than 10 dB below a neighbour within 31.25 kHz to keep AM sidebands and splatter with their carrier.
- a weaker station can stand out beside a loud line across a channel edge. From equal levels up to a 30 dB difference, the scanner looks for a dip at least 12 dB below both peaks. A station that rises and falls across the 10 dB sideband threshold can then keep its track. The peaks must be at least 6 FFT bins and about 0.6 of a channel apart. The stronger line must drop at least 12 dB three bins to either side, with no comparable peak at the opposite offset. This keeps symmetric AM sidebands together. A third station at the opposite offset can look like a matching sideband and hide the weaker station.
- without a band plan (FM broadcast, for example) only the dip rule applies, so a broadcast station stays one signal.

A track's reported bandwidth never exceeds its widest single block, so a weak track that drifts does not grow into its neighbours.

**One channel, one record.** During the background scan, a discovery on a band with a channel plan is placed on its channel (the finest channel spacing of the band plan that is at least half the signal's width: 8.33 kHz for an airband voice carrier, 25 kHz for a wider data burst): sightings whose measured centre wanders inside one channel join one record, adjacent channels stay separate records, and such a signal is never labelled `wideband`. A sighting creates no record when it does not stand at least 6 dB above the neighbouring 12.5 kHz on each side (a raised stretch of busy channels or splatter), or when its nearer edge sits within 12.5 kHz of the tuned centre, where the receiver's own DC pedestal shows. A decode still creates a record in both cases.

#### Association

One record per emitter:

- a sighting of the same family as a record joins it within the usual frequency tolerance;
- a sighting within 1 kHz of a record on the same source joins it whatever family the classifier gave it, when its occupied bandwidth lies between a third of the narrowest and three times the widest of the record's last 64 sightings (half and twice for a record that decoded or carries an identity). So a DMR signal classed analog-fm one time and fsk4 the next, or a transmitter whose measured width swings from 13 to 39 kHz, stays one discovery from its first sighting on; a plain carrier joins its own record the same way;
- for association, a record's family counts only when it decoded, carries an identity or has proof (a decode, heard analog audio or carrier-only evidence). A protocol guess alone (a candidate pocsag, dmr or analog-fm label) counts as unknown, so it never keeps records apart; the label you see is unchanged;
- a sighting decoded as one protocol never joins a record decoded as another (DMR and P25, POCSAG and FLEX);
- a record lists at most 8 co-channel partners, nearest first; partners that no longer exist or have drifted out of tolerance are dropped on both sides;
- a DMR, P25 or YSF talker id decoded on a record 6 to 30 kHz from the record that already holds it, at the same time and at least 10 dB weaker, is an adjacent-channel copy and stays on the stronger record.

#### Duplicate records are folded together

Two records on the same source whose median centres are within 1 kHz, each with a median bandwidth inside the other's bandwidth range (above) and not split by the level rule below, are one emitter and are merged, unless they carry different identities (two DMR colour codes), are two different confirmed families (a proven analog record and its decoded digital twin), are both decoded as different protocols (DMR and P25 included), or either has an operator label, note, Ignore or Keep.

The oldest record survives (a decoded one first); counts, airtime, evidence and recordings move to it and the merged-away id becomes one of its aliases, like any other merge (its own URL then answers 404). This runs once at every core start, before scanning resumes, on at most the 32 records nearest each candidate (a group holds at most 16 records; anything left over is folded at the next start), and again whenever a sighting joins a record that has such a duplicate next to it.

A start that is interrupted while folding finishes the same groups at the next start (`consolidation-plan.json` in the scanner state directory, removed once a snapshot covers the result).

#### Fragments of one channel

WaveKit folds the fragments older versions left beside or inside one channel, and retires stale ones. Before it removes a record it confirms that no evidence folder, digital voice or analog recording folder, burst capture (finished or still being written), evidence write in progress or remembered replay trial exists for it or any of its aliases; a folder it cannot check (for example a permission error) counts as present, so the record is kept. Every 5 minutes, with the inactive prune:

- records on one channel of the band plan's channel grid (the finest channel raster at that frequency, within half a channel spacing of the channel centre, and no wider than two channels) are merged into that channel's record, even when they are more than 1 kHz apart; two records merge only when they also share a channel of the finest grid at either of them, so a wide record never swallows a neighbouring narrow channel;
- the channel record is the one with an operator label, note, Ignore or Keep, else one with a decode or evidence, else the one with the most sightings (then the oldest). A record with an operator label, note, Ignore or Keep, a decode, decoded data (talkgroups, capcodes, callsigns, an identity), recordings, PSD or IQ evidence, proof, a kept recording, or any evidence the check finds, is never merged away or retired;
- merges follow the same rules as above (identity, confirmed family, decoded protocol and level split keep records apart), move sightings, airtime, first and last seen and metadata to the channel record, and the merged-away id resolves to it; a merge that would give a record more than 64 aliases is refused;
- a record with at most 2 sightings, never classified or decoded and not seen for 72 hours retires (it is deleted, like an inactive prune);
- one pass looks at up to 512 records, merges at most 32 groups of at most 16 records (it stops looking once 32 formed), retires at most 256 records and runs the evidence check at most 1 024 times; the next pass continues where it stopped. N records holding G groups of fragments and R stale records are all handled within N / 512 + G / 32 + R / 256 passes (each rounded up); the worst case for a 10 000-record store, 5 000 two-record fragments, is 20 + 157 = 177 passes (about 15 hours), while real stores, where a few per cent of records are fragments, clear in a few passes. Each merge and retirement is an ordinary journaled merge or delete, so an older WaveKit reading the store afterwards sees the result and nothing new.

**Strong overs next to ambient carriers.** A sighting at least 20 dB stronger or weaker than a record and at least 1.5 times wider or narrower does not attach to it; it gets its own record. Both differences are needed, so a fading mobile or a noise record whose width swings stays one record. With 3 or more observations the record's medians are compared; a younger record is compared sighting by sighting. This applies to every merge path. An overloaded sighting never raises a record's best level, and a record's class is the majority of its last 64 observations, not the latest one.

**Pager data is not voice.** A closed live-audio transmission is not stored as an analog voice (`analog-transmission`) Activity row when Activity accepted a paging or APRS decode from the same source within 1 250 Hz of its frequency, during the transmission or up to 1 s before or after it, on a channel whose tuning WaveKit commands or relays. The pager decode is the record of that burst, and identify attaches no analog proof for it (no `analog-fm` candidate).

The decision waits 1 s after the final close is published, so voice rows are stored one second later than before: an ordinary squelch close is already final only after the 1.5 s merge gap, so its row appears about 2.5 s after the audio ends. The `live-audio:transmission` WebSocket events are unchanged. When anything is unknown (no provenance, unverified tuning, more than 8 closes waiting) or at shutdown, the transmission is stored as voice, as before.

#### Decodes reach the discovery

A protocol that confirms on two matching decodes (a POCSAG or FLEX capcode, an APRS address, an rtl_433 device, a DMR colour code, an AIS, ACARS or VDL2 identity) pairs them across every probe and configured decoder on the same discovery (or, before it has one, the same observation): one decode in each of two short probes confirms. The two decodes must be at least 2 s and at most 5 min apart, so one transmission heard by two decoders at once counts once; a repeat within 5 min refreshes the window.

At most 4096 identities are remembered; the oldest go first. A replayed IQ capture still pairs only within its own replay. A configured decoder's decode names tracks by occupied-span containment with a small placement tolerance (see Ambient identification below). Ambiguous signals receive no identity. Activity rows from scanner probes carry the probe's channel frequency, rtl_433 rows its own `freq` estimate when it lies in 24 to 1766 MHz and within the usable 80 % of the input it heard (0.8 × sample rate / 2 of its channel, ±409.6 kHz at 1.024 Msps), else its channel frequency (also when the input rate is unknown).

With no channel, on the raw capture, the estimate is checked the same way around the centre rtl_433 started on and the row has no frequency otherwise, also after a retune with no restart, since its `-f` is fixed at start. Such a row's `basis` still reads `channel` although the value is an estimate, and its `tuningTrust` stays `unverified`. readsb rows are 1090 MHz.

#### One record per ACARS or VDL2 channel

ACARS and VDL2 channels lie on the 25 kHz raster, and a confirmed, CRC-clean ACARS or VDL2 decode from a `commanded` or `relay` source lands on its channel's one record. A record is that channel's when it lies within 4 kHz of it (3 999 Hz is, 4 000 Hz is not; less than half the 8.33 kHz spacing, so a neighbouring channel's record never is). A channel anchor, the record such a decode opens where no record exists, owns its channel: no spectrum discovery opens within 4 kHz of it, a live observation there stays with the anchor, and every later decode at the channel is the anchor's.

With no anchor, the stored spectrum discovery at the channel (the one already decoded as the protocol, else the only one in reach) is the owner and takes the decode, from any epoch: the decode lands on an observation when exactly one in the same tuning epoch matches its time (from 2 s before its start to 2 s after its end). If two transmissions match, even from the same aircraft, the decode proves the channel in memory and neither transmission gets the message.

A channel proof names the owner's observation on the air when the decode arrived (within the same 2 s window, of the decode's epoch), fixed then: a later transmission joining the record is never named by it. With none on the air it names no observation, and with two (one over ending as the next starts) it names neither, so neither is refused as a recording on it. When the reach holds two or more records and none is decoded as the protocol, or the owner's tuning is not trusted or it is decoded as another protocol, the decode opens an anchor instead.

A restored owner (after a restart) shows as unproven, at its last protocol as a candidate, until a fresh confirmed decode; identify does not answer from it.

#### A POCSAG identity needs a page or a repeat

POCSAG's 32-bit sync is short enough for chance to find on voice and noise, about once per 33 minutes of decoding at worst, and multimon-ng then prints whatever follows it. The scanner reads a decode as follows, on every channel and whatever its spectral class:

- A probe identifies on one decode only with an alpha or numeric body of at least 8 characters, padding not counted, at least 90 % of it printable and, if numeric, at least 90 % digits, spaces and dashes. Fed random bits after a chance sync, multimon-ng 1.2.0 printed 8542 decodes, of which 3.6 % passed a bar of 4 characters and 0.15 % pass this one: a false identity per 240 days of decoding instead of per 10. A shorter real page needs a repeat. A configured decoder needs two decodes whatever the body, and pairs a page with text only with different text: identical pages 60 s apart do not identify, while tone-only decodes pair on spacing alone.
- Any other decode needs its address again, 2 s to 5 min later, as above. A replayed capture holds the 2 s minimum too, measured on the decode's own time. A tone-only beacon about every 60 s therefore identifies on its second decode, on a channel read as `analog-fm` too; a shorter window on `analog-fm` channels would only lose that beacon. Chance repeats of an address are negligible if false decodes are spread evenly over the 2²¹ addresses, but a false address that recurs on one channel can not be told from a beacon without further evidence. This is a known limit.
- Addresses 0 to 7 with function 0 count as a repeat only across separate transmissions. They are what an all-zero word decodes to, so a slicer held on one level after a chance sync prints them for as long as it holds, about every second at the slowest. One decoder counts such a decode only after 30 s with no decode of any of those addresses, and a decode inside that gap also voids the decodes before it, so the end of a run only starts a new pair. A beacon on address 3 every 60 s identifies on its second decode. The memory of a run lasts as long as one decoder runs: a run met by two separate short probes can still pair their first decodes (a known limit). With a body as above such an address identifies as any other does.
- An accepted capcode stays accepted, but a decode with no such body counts on its own only while the capcode's last counted decode is at most 5 min old, the pairing window. Past that it needs a pair or a body again: two chance syncs once paired on a discovery do not let a false line identify a month later. A beacon about every 60 s keeps its capcode fresh. Addresses 0 to 7 keep the 30 s quiet rule after acceptance too, so a stuck slicer's run never counts past its first decode. FLEX capcodes age the same way.

FLEX keeps its 4-character bar; this rule is measured on POCSAG only.

To find discoveries by what a decoder reported, `GET /api/scanner/discoveries?identity=<kind>:<value>` (for example `identity=dmr-cc:1` or `identity=pocsag-capcode:1234567`) keeps those whose identity has that kind and value, ignoring case and surrounding spaces. The free-text `q` matches the operator label or the identity value; talkgroups, callsigns and other metadata are not searched. See [API.md](../API.md#get-apiscannerdiscoveries).

Discoveries read through `GET /api/scanner/discoveries` carry `coverage` when decoder status is known: up to 3 decoders whose placements cover the discovery's frequency on one of its sources, with their state (`running`, `suspended` with its reason, or `stopped`). A channel placement covers its channel centre plus or minus half the channel width the decoder is placed with (`channelWidthHz` on the decoder status placement), or 12.5 kHz when it reports none. See [API.md](../API.md#discovery-coverage).

### Storage

Storage layout under `scanner.storage.dir`:

- `discoveries.json` (snapshot), `journal/` (daily observation journals `observations-YYYYMMDD.jsonl`, split into parts `observations-YYYYMMDD-0001.jsonl`, `-0002` … within a day), `jobs.json`, `settings.json`;
- `engine/` (per-source detector state) with `engine/occupancy/` (occupancy history); for rtl_tcp U8_IQ sources both are kept per receiver in `engine/receivers/<source>/<receiver key>/` (`engine.json`, `occupancy.json`), and the files from before are taken over once by the first receiver identified (see [CORE-REFERENCE.md](../CORE-REFERENCE.md#learned-state-per-receiver));
- `recordings/dv/<discoveryId>/` (digital voice WAVs, see [Digital voice recordings](#digital-voice-recordings)), `recordings/analog/<discoveryId>/` (analog voice WAVs, see [Analog voice recordings](#analog-voice-recordings)), `evidence/<discoveryId>/` (`psd.json`, `iq-*.cu8`);
- `captures/` (burst IQ captures). An unreadable `.scanner.json` sidecar hides its capture from the list but preserves the IQ and manifest. Repair the sidecar and restart to reindex it. Cleanup of captures with missing sidecars waits for a startup without a pending backup.
- `iq-captures/` (protected mode with `iqCapture.enabled` only: short narrowband captures waiting for replay, deleted at their result; see [IQ capture on detection](#iq-capture-on-detection)).

**Discovery edits.** PATCH updates the store and publishes events in the usual
order. The request waits up to five seconds for every journal line of that
edit. Reception and detection continue. An unconfirmed write returns
`SCANNER_DISCOVERY_WRITE_UNCERTAIN` (503). There is no rollback that could undo
a later edit. A rejected append requests a snapshot, even with scanning
disabled. A restart recovers the snapshot and the readable journal entries.
DELETE does not wait for its journal line.

Every store change is appended to the journal at once, so `discoveries.json` is only rewritten (compacted) to bound replay and let old journal days be pruned. A compaction is due once the journal written since the last one passes the snapshot's own size (at least 1 MiB) or half of `storage.maxJournalMb`, whichever is smaller, or once the store has changed and 24 h have passed; raising `maxJournalMb` therefore spaces compactions of a busy, large store further apart.

A write budget of 1.5 GB a day sets the shortest gap between two: the snapshot's size x 86,400 s / 1.5 GB (86.4 min at 90 MB, 10 s for a store under about 170 KB), so a burst of activity or a tiny `maxJournalMb` cannot rewrite the store more often. At today's typical rate (about 655 B/s of journal, 57 MB a day) a 90 MB store compacts about 1.7 times a day: about 0.21 GB written a day, journal included, where the size-scaled cadence before wrote 2.06 GB.

The journal since the last compaction, which a restart replays, is then up to 32 MiB at the default cap. Start-up, consolidation and shutdown snapshots are written whenever they happen. A journal that has to refuse lines (backlog full or a failed write) refuses every change, recordings included, until a snapshot covers it, so that snapshot starts within 1 s whatever the store's size. If the journal keeps refusing while snapshots succeed, the sixth hole snapshot in a row waits 2 s and each further one twice as long, up to 5 min (2, 4, 8 … 256 s, then 300 s) and never longer than the write-budget gap (10 s for a small store); a hole that comes 10 min or more after the last hole snapshot starts over at 1 s.

If a journal append fails, WaveKit tries to truncate the part to its previous
length. If that also fails, it leaves the part closed and resumes in a new
part after a snapshot covers the failed batch. This keeps later edits separate
from the incomplete line.

A failed snapshot is retried after 10 s, then 20, 40, 80 s and so on, up to 2 h but never sooner than the write-budget gap (86.4 min at 90 MB), or up to 5 min while a hole waits; the first success resets it. A journal-size snapshot the main thread must build (snapshot worker unavailable) also waits 1 s per MiB of snapshot (88 s at 88 MiB) when that is longer. Any snapshot the main thread builds, a hole's included and a snapshot worker's fallback included, also starts no sooner than nine times its last main-thread build after that build ended (24.3 s after a 2.7 s build), so recurring holes keep main-thread snapshots under 10 % of the core's time; the first hole after a quiet spell is still covered within 1 s, and snapshots the worker builds are not delayed.

Snapshot timing runs on a monotonic clock, so setting the system clock back does not delay snapshots. A crash or restart replays the journal written since the last snapshot. The journal is read in 256 KiB pieces: lines the snapshot already covers are recognised by their leading `seq` and skipped without being parsed, so a large day file the snapshot covers costs a byte scan, and both the read and the replay hand the event loop back every 8 ms.

WaveKit reads the snapshot and all journal parts before backup, cleanup or repair.
A failed listing, an I/O error, a length mismatch or five seconds without read
progress reports `state-unreadable`. Scanner state stays read-only until restart.
A missing snapshot or journal directory is normal on a fresh install.
A corrupt snapshot stays in place and makes history read-only. A missing
snapshot with signs of earlier history, a journal gap, an invalid complete
line or conflicting entries can instead start [protected recovery](../SCANNER.md#recovering-history).
WaveKit preserves the originals before repair, protects earlier recordings
and accepts new entries. If it cannot secure the recovery copy, history
stays read-only. A torn final append alone can still be repaired.

Assigning the last safe journal number
immediately blocks further discovery edits, including deletion and evidence
cleanup. History stays read-only on restart. WaveKit can show finds from the readable
journal, but this list may be incomplete. Restore a verified copy before editing.
The main thread checks ownership immediately before renaming a snapshot,
including one staged by the worker. After losing ownership it discards its
temporary file. A snapshot covers journal parts for deletion only after its
file and the directory entry have both been synced. A restart repeats the
directory sync before pruning.

A torn final line (a crash mid-write) is cut off and counted as dropped. With a sound base, a missing `seq` (a corrupt or lost line) withholds only that line: every valid line after it is still replayed in `seq` order, recovery is reported degraded, and the start-up log names the first missing `seq` and how many are missing. New changes are written at once, and the next snapshot keeps what was replayed. Day files whose `seq` runs backwards (the system clock was set back between days) are put in order and replayed normally.

Journal size: `storage.maxJournalMb` bounds the whole `journal/` folder, today included. Each day's journal is written in parts of an eighth of the cap (8 MiB at the default 64 MiB, never under 64 KiB); a new part starts once the current one reaches that size. Once the first storage maintenance pass after start-up has read the caps, a write that takes the folder past the cap deletes the oldest parts that the last snapshot fully covers right away, in the background, without waiting for the next retention pass: older days first, then the oldest parts of today.

Before that first pass, parts are 8 MiB whatever the cap. When such a prune finds nothing more to delete, or fails, the next one waits until a snapshot covers more of the journal. It never rewrites or shortens a file. A part holding any change the snapshot does not cover yet is kept, because a restart has to replay it, so the folder can exceed the cap by up to one part plus the changes written since the last snapshot. Deleting a covered part loses no scanner state, since every change in it is already in `discoveries.json`.

What goes is the raw change history in those lines, including the merge alias listings the start-up folder check reads, so a folder an older core released can only be traced back through the parts still on disk. `maxAgeDays` deletes parts by their day, the same way. A core from before this change reads only each day's first part (`observations-YYYYMMDD.jsonl`), so after a rollback it does not replay changes in later parts that no snapshot covered.

It never prunes the later parts either, and it can number new changes again with `seq`s already used in those uncovered parts: upgrading again before that older core has written a snapshot then reports recovery as degraded.

<a name="am-backup"></a>

**Downgrading after the `analog-am` class.** This version stores AM voice discoveries with class `analog-am`. An older WaveKit does not know that class: it rejects the whole `discoveries.json` snapshot (moved aside as invalid) and every journal mutation that names it, so its AM records are lost and the rest is rebuilt from the journal alone. Before upgrading a host you may need to roll back, stop WaveKit and back up `scanner.storage.dir`.
To downgrade, [preserve the current state](#rolling-back-across-versions) and restore the pre-upgrade backup on a separate copy. Discoveries since that backup remain only in the newer state.

If saved settings cannot be read, [retention pauses](../SCANNER.md#settings) for
existing data. New covered journal parts can still rotate under the configured
budget. The fixed operation count and free-space checks still apply.

Retention: the `storage.max*Mb` caps, `maxAgeDays` (recordings, evidence and journal files), `discoveryMaxAgeDays` (discoveries not marked `keep`) and `maxDiscoveries`. When free disk drops below `minFreeDiskMb` the status reports `disk: "disk-low"`: recording and evidence stop; discoveries keep updating. Privacy: identifiers (talkgroups, radio ids, callsigns, capcodes) stay on the host; nothing is uploaded.

In protected mode the first retention pass counts the PSD and IQ files in each discovery folder. Later passes check folders where the scanner wrote or removed files and those due for expiry. If a partial count puts evidence over quota, the scanner defers all evidence cleanup and requests one early pass to check the storage root and count every folder again. If you edit files by hand inside an existing folder, the scanner may only notice at the next full check, on the first pass after two hours or after a restart.

The recordings quota is independent of evidence. An unreadable `evidence/` folder no longer blocks analog voice recording.

### Digital voice recordings

The [digital voice service](../DIGITAL-VOICE.md#call-recordings) can record clear calls
from scanner probes. The rules below concern native per-call WAVs written by
dsd-fme itself.

**Auto and DMR probe steps write no per-call WAVs**, even with `record.voice` on (the default). In auto mode, a file named for a later P25 call can contain earlier DMR audio. This also costs the P25, YSF and D-STAR files previously recorded in auto. Call metadata and live audio follow the same rules as before. Without a file, an interrupted call adds no `cut` mark and an encrypted call adds no `encrypted-dropped` mark or recording ID.

Explicit non-DMR steps still record when enabled. At probe stop, the scanner matches WAVs to the track's observations and calls by talkgroup, source and time (2 s slack). It deletes unmatched files and all files on low disk. If any match is encrypted, the scanner deletes the WAV and marks the observation `encrypted-dropped`, even if a clear call matched more closely. An unfinished `TEMP_` file is deleted and a matching observation marked `cut`. The scanner removes leftover probe folders at startup.

Other matches move to `recordings/dv/<discoveryId>/` while there is room. Each move reserves at least 16 KiB against a shared limit of 1% of the recordings quota or 1 MiB, whichever is smaller. Existing files in kept discoveries count too. The scanner drops new matches that would exceed the limit. **No probe call file is listed or served**, including files from older versions. The stored file cannot prove the call was clear. It stays out of observation `recordingIds` and `GET /api/recordings`, and both download routes return 404. Normal scanner retention still applies (`storage.maxRecordingsMb`, `storage.maxAgeDays`, discovery Keep and deletion). The passive job probes only with `scanner.passive.offsetProbes` on.

### Analog voice recordings

The scanner reports the detected signal span to Activity for each kept file.
It measures from the first detected sample to the last, split at file boundaries.
This includes pauses between joined transmissions. The audio can start earlier
or end later because the recorder keeps pre-roll and a closing hang. The
detected span is an estimate of time on air, independent of file processing delays.

A recorder decision keeps the receipt outcome and a closed error code, so a store failure is told apart from a cancellation while the decision codes stay the same. Its log line also carries the closed `receiptCut` (the end the operation was given) and `receiptFailure` (which check refused it: `cancelled`, `authority-unhealthy`, `discovery-removed`, `association-lost`, `binding-unusable`, `binding-not-live` or `commit-plan-stale`), since `admission-denied` covers most of them.

By default the scanner tries to record analog FM voice during passive reception and sweep holds. A file can contain joined transmissions or part of a longer call. It stores accepted WAVs (8 kHz, mono, 16-bit) under `recordings/analog/<discoveryId>/`. `GET /api/recordings` lists them as kind `scanner-analog` with the discovery's frequency and the file's duration. No channelizer and no channel tier are needed: the scanner demodulates the channel from its own wideband IQ ring.

#### What is recorded

A narrow track (occupied bandwidth up to 16 kHz) classified `analog-fm`, on `commanded` or `relay` tuning. The recorder does not wait for the classifier: a clean, narrow track that is not a burst, in a range a band plan lists for `analog-fm` (or that no band plan range with protocols covers), starts a recording in memory as soon as it appears, from the pre-roll. Nothing is written or reserved on disk until the observation is classed `analog-fm` (in any snapshot, the closing one included, or by the recording's own audio, below) and the audio sounds like voice; then the file is written from its start, so a class that arrives late, or only when the track closes, still keeps the whole transmission. "Nothing before the voice" is about the disk, not the file's content: once the voice check passes, everything buffered before it goes into the file too, the pre-roll before the track's onset and whatever the track carried before the first word (a carrier keyed up before speech, a line the voice's track took in, the hang after an earlier over joined by `hangMs`).

##### Own-audio class

**The recording's own audio classes it too**, for the recorder only. The spectrum alone can read a weak or low-deviation NFM over as a narrow digital class for its whole length (as `gmsk-narrow` or `fsk4-6k25`, or burst-like `ook-burst` at its start), so such a class never bars the recording on its own: only a class the channel tier refined, or one backed by a verified decode of the observation, counts as definitely not analog. Instead the recording's own audio may class it, over one file's audio inside the track, when all of these hold: the voice check below passed; one standard CTCSS tone (one of the 50 EIA/TIA-603 tones) dominated the sub-audible band in at least 8 of the tone detector's 500 ms blocks (one every 250 ms), in at least 90 % of the blocks any tone won and in at least 40 % of all blocks (speech over the tone can take the others), never missing more than 8 blocks (2 s) in a row; the tone reads at most 2.5 kHz deviation (only a strong data fundamental reads more: alternating 2FSK at 200 baud is a 100 Hz square wave); and the audio sounds like speech: of at least 2 s of 50 ms frames (after 500 ms to settle), at least half rise and fall like syllables (the analog trial's syllabic index of at least 0.3) and at least 10 % of them also repeat at a voice's pitch (a normalised autocorrelation of at least 0.5 at a period of an 80 to 400 Hz fundamental).

These hold for the file so far when the class is given, and the recorder checks them again over the whole file when it ends, all but the 40 % share and the 8-block gap: those measure how much a voice's pitch (often within the CTCSS band) took the sub-audible band from the tone, not whether the file is voice. In the truth scorecard's synthetic speech over a 300 Hz-deviation tone the tone won 27 to 59 % of an over's blocks, and a 12 dB over classed on its first 5 s then missed it for 9 blocks (2.25 s) in a row, which the class's own gap rule would bar.

A file that no longer passes then (5 s of speech followed by 11 s of a bare carrier, for example: the speech test fails) is discarded (`discarded:unclassed`), and one being written is cancelled. A file that continues such a recording after a 120 s roll-over carries the class of the file before it and is not tested again, so a toned over that runs past 120 s keeps its later files even when they hold no tone of their own. That class only lets the recorder keep the file: it adds no tone evidence and no class or label to the discovery, and a later definite other class (a verified decode, the channel tier), on a snapshot or the close, still discards the recording and cancels a file being written.

The speech test is what rejects data and noise: in synthetic tests alternating 2FSK (200 and 134 baud, ±600 and ±2400 Hz), random 4FSK at 4800 baud and POCSAG-like data at 512 and 1200 baud are never classed (their level is steady), nor are a carrier with only a CTCSS tone fading at a syllabic rate under noise, or noise modulation keyed at a syllabic rate over a tone (they rise and fall, but FM noise never repeats at a pitch: no such frame reached 0.5), while syllabic voice over 67, 100 and 254.1 Hz is (83 to 100 % of its frames periodic).

A weak synthetic voice (one pitched syllable in six, the others noise-like, about 12 dB above the noise in 12.5 kHz) has 16 to 20 % of its frames periodic, against the 10 % required, and one with one pitched syllable in twenty 5 % (not classed); of the synthetic data signals that rise and fall at a syllabic rate over a tone, POCSAG-like 1200 baud data keyed at 2 Hz reached about 6 %, and 4FSK, FFSK and AFSK1200 keyed at 4 Hz under 1 %.

It is a heuristic with limits: a periodic waveform keyed on and off at a syllabic rate over a steady standard sub-audible tone is classed (a square wave switched at 4 Hz, DTMF digits, a five-tone selcall such as ZVEI, a CW ID, or AFSK keyed at 3 Hz, each over a CTCSS tone), a voice that does not rise and fall (a steady test tone) is not, and neither is a voice with no CTCSS tone read as digital for its whole length (a known limit), or an over shorter than about 3 s.

**A second own-audio class, by speech alone**, classes a voiced recording with no tone when all of these hold: the channel's own trials (its own analog trials; a co-channel discovery's never count here) heard voice at least 10 times and on at least 30 % of their attempts (no data channel measured reaches 10 %, voice channels 70 % or more); no strong prior stands on the discovery (it was not admitted as one only its tone may class: no pager or data decode, no digital channel) and no digital class backed by a decode or the channel tier was seen on it; the track's latest spectral class is not digital (`carrier`, `unknown` or `analog-fm`: a repeater that holds its carrier through pauses reads `carrier`); and the file so far reads strong speech: over at least 3 s (94 frames of 32 ms), an envelope range of at least 15 dB in one whole 3 s window (a shorter stretch, such as the loud pre-roll before a steady tone, never counts) and at least 5 % of its frames repeating at a voice's pitch (the speech measure of the content checks; digital, flat-carrier and noise files stay under about 10 dB, real voice reads 30 dB or more).

While the channel's trials or priors refuse the class, the recorder asks again once per second of the file's audio, so a channel whose trials reach the bound mid-over classes it within about a second. Paging audio can read as strong speech too; its channel's trials never hear voice, so it is not classed. The strong-speech test also hears the pre-roll and is weak on bursty audio, so the trial gate (at least 30 % of the channel's own attempts heard; measured data channels reach at most 9 %) is the real protection, and it must not be loosened on the assumption that the speech test is strong.

The same strong-speech test runs again over the whole file when it ends; a file that fails it is discarded (`discarded:not-speech`), and a roll-over file of such a recording carries no class and is tested on its own. A long carrier after a few seconds of speech fails it once the carrier's frames bring the pitched share under 5 %; a shorter one (5 s of speech then 30 s of carrier) passes, as the same over classed `analog-fm` by the spectrum is kept, and the sweep's voice hold ends at the same moment for both.

Everything else about a class by the recording's own audio below applies to it: the recorder's class only, a low slot priority, and a later definite other class still discards it. A recording classed only by its own audio keeps a low slot priority: a track classed `analog-fm` takes its slot whenever every slot is held. Any other waiting track (a shadow, digital class or not) takes it once the recording has heard 8 s of audio inside its track, unless the recording is shielded: its voice is on air (a voiced window in the last 2 s) and it is the oldest such recording on its source (one at most with the default 2 recordings per source, none with 1).

A shielded recording keeps its slot until it has heard 60 s. Keyed data over a tone also reads as voice on air, so recordings classed only by their own audio never keep every slot from a waiting track: with two of them, the newer one yields after about 9 s (1 s judging delay included). A weak voice over shorter than 60 s that is shielded is recorded to its end; a longer one, or one that is not shielded (a second recording of this kind on the source), can lose its slot to a waiting carrier or data track, keeping its file so far.

It then ends (`evicted`) and keeps its file so far, which is still checked over its whole length and ends with its own decision (`finalized`, or `discarded:unclassed`). Its observation is not refused: for up to 3 s it waits for the track it gave its slot to, then a later snapshot of it may start a recording again. With no other track waiting it records on. A shadow of a track with such a digital spectral class has the lowest slot priority: any track classed `analog-fm`, or a shadow of a track without a digital class, takes its slot when every slot is held.

Another digital track does not, with two exceptions where any waiting track takes the slot first: the shadow's file can no longer be classed by its own audio (no standard CTCSS tone won its blocks for more than 8 blocks, 2 s, in a row, so at the earliest after 2.5 s of audio, 3.5 s with the judging delay), or the same observation's shadow already ended unclassed in an earlier visit (after that, it is recorded only while no other track waits, so a data signal keeps others out of a slot for its class window once, not on every visit of a sweep).

Such a shadow then ends (`evicted`) as if its window had run out. It is discarded when it has not sounded like voice within 3 s of audio inside the track, or is not classed within 12 s (an unclassed data signal holds a slot once per visit, for at most about 13 s with the 1 s judging delay; its observation starts no other shadow in that visit, the same source stream and tuning, and only a later `analog-fm` snapshot starts a recording for it then, while a later visit of a sweep may shadow it again; one classed by its own audio is bounded as above).

The synthetic voices of the tests, the weak one included, are classed 3.6 s after their onset (the earliest the 2.25 s of tone and 2 s of speech frames allow, with the judging delay); the 12 s window leaves room for an over whose pitched frames come later. While two digital shadows that can still be classed hold both slots, a weak voice read as digital waits for them (its start can then be cut, from the 3 s IQ ring). A recording still unclassed is not ended by time otherwise (its class may come only at the close), but it gives its slot to any track classed `analog-fm` that needs one, voiced or not (a narrow data signal such as 4FSK can sound like voice).

When the last track closes, the recorder checks the final syllables immediately using the closing spectral reading if available. If more than 500 ms of input still needs demodulating, or 20 reads cannot catch up, it discards the unclassified recording and counts the decision. A track still without an `analog-fm` classification, or classed as something else (a decoded digital protocol, or a channel-tier class) before a snapshot classed it `analog-fm`, leaves nothing.

A retune that ends such a recording before its class arrives keeps its voiced audio in memory for the track's closing snapshot, at most 2 s of signal after the retune (4 such recordings at most, the oldest dropped first); once every track that joined it has closed, a close classed `analog-fm` writes it (observation recording `cut`); an encrypted or opted-out close of any of them, anything else, or no close in time, drops it. At most 60 s of audio per recording waits in memory (960 KB of PCM and up to 960 KB of tone samples); a recording whose file cannot be written by then (no discovery yet, or a store that does not take it) is dropped.

Encrypted, edge, spur, IQ-image, truncated, wider (past 25 kHz, or past 16 kHz without a peaked spectrum) and unverified-tuning tracks are never recorded. A recording is discarded when any track it joined turns encrypted (encrypted evidence that arrives only by the track's close counts too, even when that close brings the first `analog-fm` class) or unclean (edge, spur, IQ image, truncated, wider than 16 kHz), or loses its last covering job with `record.analog`, and when such a track appears on the recording channel (within 5 kHz).

One exception: a spur or IQ-image flag first seen after the recording was classed and sounded like voice, and present on fewer than half of its snapshots so far (its start and every update and close of the tracks it joined), does not discard it; its files are written but give no tone evidence. Such a flag is then not the track's artefact verdict either: the observation stays on its discovery instead of being unlinked as a spur or an image, and is not refused an analog trial for it, for as long as the recorder keeps the recording.

Each flagged snapshot asks the recorder again, after every other check the recorder makes on that same snapshot (encrypted evidence, a lost `record.analog`, a definite other class, an edge or truncated track, the share of flagged snapshots): a snapshot that discards the recording unlinks the observation at once, and so does every later one, its close included, so a spur or an image never stays listed without its recording. While the recording still runs, a later majority of flags unlinks it even after a first 120 s file was finalized.

Once the recording's files are ended (a retune or sweep hop ended it before the track's close) no recording counts the track's snapshots any more: its later spur or image flags up to the close no longer unlink it, unless that snapshot carries another veto (encrypted, `record.analog` lost) or a file is lost (aborted, failed to write). This is how a repeater's voice ends: when the voice stops, its track narrows to the carrier, and a learned spur line one FFT bin beside the carrier can then cover every bin of the track for a block, which raises the spur flag; before, the observation was unlinked at that moment and the whole voiced file was discarded at its end.

A flag before the class and the voice, on half of the snapshots or more, or with a truncated track still unlinks it. A recording whose discovery merges into another while it records is kept and belongs to the surviving discovery (its file stays in the merged discovery's folder, which the survivor adopts); a co-channel split that moves its observation onto the linked twin keeps it the same way, and it belongs to the twin (its file stays in the original discovery's folder); only a discovery deleted or evicted meanwhile still loses it.

A finished recording belongs to the discovery that lists it, wherever its file lives: deleting, pruning or evicting the original discovery, or folding it into another and deleting that one, leaves the twin's file and its folder in place and the file stays playable; a Keep of the twin protects it from retention by age and size. Deleting the twin leaves its file in the original discovery's folder until that discovery is removed or age and size retention remove it.

A reading wider than 16 kHz but up to 25 kHz (one channel, where the classifier's `wideband` starts) never discards a recording, before its class and voice or after them, on any share of the snapshots: a voice can read a little over the bound, and a weak steady line 6 to 10 kHz away (a receiver spur, a neighbour's carrier, about 16 dB under the voice) joins the voice's track, which then reads 17 to 22 kHz from its first snapshot on, while the recording hears the same ±8 kHz channel whatever the reading says.

Such a reading also starts a recording when its spectrum is peaked (FM voice); a flat top (wideband data) or a narrow peak (a line) does not, and a later snapshot may still start one. When the line was on air first, its track (and a recording of it) is the one the voice joins, and that track's centre walks from the line onto the voice over a few snapshots: a recording that has not sounded like voice yet and whose own track's centre moved more than 2 kHz from where it listens (the ±8 kHz it hears less a voice's ±5 kHz and one 1 kHz bin) starts again at the new centre, from the track's onset in the IQ ring, at most 3 times per track, and 3 times per channel (within 12.5 kHz) in any 240 s whatever track it is, so a track's successor after its 120 s rollover does not get 3 more (a track that keeps wandering and is not voice holds a slot for at most 4 × 9 = 36 s per 240 s on its channel; a recording of the channel that sounds like voice gives the channel its 3 back, so the next over beside the same line can be followed onto its voice again).

The voice's key-up beside the line can read past 25 kHz on one snapshot: before the voice that ends the recording without refusing the track, which starts again at its next reading within a channel, within the same 3 restarts. What ends a signal let in this way that is not voice is the voice check below: nothing is written until the audio sounds like voice (then the buffered audio before it is written too, as above), and a recording that has heard 8 s inside its track (3 s for a digital spectral class) without voice ends and its observation is not recorded again; the sweep keeps the hop for it at most the 3 s wait for a voice answer once per visit, and holds it for voice only while voice is on air.

Such a recording gives no tone evidence. Past 25 kHz, or with no reading, a wide reading first seen after the class and the voice is kept under the same share as those flags (readings up to 25 kHz do not count in that share); a broadcast FM signal reads wider than 25 kHz from its first snapshot and is never recorded. If no voice follows, the sweep's voice hold ends as usual. A wide reading does not touch the observation's discovery. A recording's tone evidence is published only once the recording has ended and all its files are written, and only if none of its snapshots was unclean, so the first file of a 120 s roll-over finalized before such a flag gives none either.

Such a flag on half of the snapshots or more, one seen before the class and the voice (a wide reading past 25 kHz too), and every other flag still discard it. A snapshot with several flags is judged on the strictest: a wide reading never hides an edge or a truncation. The decisions of a recording with an unclean snapshot carry `unclean`: which flag (`spur`, `iq-image`, `edge`, `truncated`, `wide` or `tuning`), which snapshot raised it (`snapshot` for an update of the recording's own track, `joined` for another track merged into it, `close` for a closing snapshot), when (`atMs`, ms of signal after the onset), how many of its snapshots were unclean (`flagged` of `snapshots`) and whether it was kept (`kept`); the decision's log line carries the same.

The discard covers every file of the recording not yet written, the first file of a 120 s roll-over still being finished among them. A covering job with `record.analog: false` stops the recording unless another covering job (the passive job, for example) records analog; an observation no job covers is recorded.

#### Voice only

A file is kept only if its audio inside the tracks (trimmed by 100 ms at each end, so pre-roll, hang and squelch noise do not count) has three 500 ms windows that sound like voice: louder than −36 dBFS above 500 Hz, with more energy at 500 to 1200 Hz than 1.4 times the energy above 1800 Hz. Windows slide by 100 ms, so three span at least 700 ms of audio: one stray window of noise or of a data burst's edge does not start a file. A 1.5 s over leaves 1.3 s after the trims, 9 windows, of which voice must fill 3.

An over that ends before three windows passed is judged when it ends: it is kept when half its windows (rounded up) passed, so a 1 s over (4 windows) needs 2; when 2 passed in an over of at most 9 windows (1.5 s), so a short word at the start or end of a 1.1 to 1.5 s over is kept; or when 2 consecutive windows passed, at any length (a word spans adjacent windows). One isolated window never keeps an over of 3 windows or more. Audio too short for one window is judged on all of it when the file ends, if it lasts at least 200 ms: an over of 400 ms or more can be kept (a 600 ms over leaves 400 ms after the trims), a shorter one never is.

A steady unmodulated carrier or a spur misclassified as `analog-fm`, and a carrier with only a CTCSS tone, leave no file. A recording that has heard 8 s of audio inside its tracks without one voice window ends, and that observation is not recorded again (a steady or idle carrier holds a slot for about 9 s at most, judged 1 s late); once a recording has sounded like voice, this no longer applies, so a silence of 8 s or more later in a conversation (after a 120 s roll-over, for example) does not end it.

When every slot is held, a new track classed `analog-fm` takes a slot: that of an unclassed recording of a track with a digital spectral class first, then that of a recording classed only by its own audio (file being written or not), otherwise the oldest recording without a file being written that is either still unclassed (voiced or not) or has heard at least 2 s without sounding like voice, so neither steady carriers nor unclassed signals keep a voice out.

When equally eligible shadows start at the same sample, the recorder gives up a silent one before a voiced one. If both have the same voice status, the lower peak SNR gives way first. Equal readings keep the oldest-first rule. A track not classed yet takes the slot of an unclassed digital-class recording when its own spectral class is not digital, and, whatever its spectral class, that of a recording classed only by its own audio past its hold (above).

A voice that pauses for more than 8 s at the start of a transmission is lost. A CTCSS tone is never required. A carrier received under the FM threshold (about 3 dB over the channel noise) produces click noise that can pass.

#### Never digital or paging

The recorder does not record, and discards before it is written, a transmission that is not analog voice: a verified decode or the channel tier gives its own track a digital class (`fsk4-12k5`, `fsk4-6k25`, `tdma-ms`, `fsk2-wide`, `gmsk-narrow`), or its discovery, or the discovery it was merged into, is decoded as a pager, data or digital voice protocol (POCSAG, FLEX, DMR, APRS, AIS and so on) while the transmission is on the air. That decode belongs to the whole discovery, not to the recording's own signal, so only one made from the recording's pre-roll start (less half a second) until it ends, its hang included, counts, and only one of this transmission or one that names no transmission (a channel decoder's), the latter only when made at or after the transmission's onset (a decoder's lag can stamp an earlier over's decode just after the next one starts): a decode of an earlier over, as on a repeater that carries analog FM and DMR or C4FM on one frequency, refuses and discards nothing by this rule (the channel rule below applies to it unless analog voice was heard there).

A digital class read from the spectrum alone never refuses or discards a recording: a weak or low-deviation voice can read as one for its whole length, so it records exactly as before. An undecoded digital signal that the spectrum also reads as analog FM may still be recorded (the channel tier is off by default). When another signal with such evidence joins a recording's channel during its hang (its own class, a decode of it, or a decode of its discovery), the recording ends where that signal starts and what it holds before is kept.

Audio the recorder already wrote cannot be taken back: when that decode arrives more than about a second (the recorder's write delay) after the signal started, up to the decode delay of that signal may remain at the end of the kept file. When the signal had started before the file being written (after a 120 s roll-over), that file is dropped if the signal was still on the air when it opened, and kept (judged as any other) if the signal had ended by then; files before it are never touched.

Only that signal is refused: a voice still on the air when it joined goes on recording in a new file from where the kept file ends (from the end of the joined signal once that has ended, and never before audio already written to the kept file, so no audio is in both files), so the part of the joined signal that overlaps the voice after that point is in the new file, and the voice before and after it is not lost. A channel starts such a new file at most 3 times in any 240 s: when other signals keep joining a voice more often than that, each is still refused, but the voice goes on in the file it is in, with their audio in it.

The other way round, when the recording's own signal turns out not to be voice (a short digital burst whose decode or channel-tier class arrives only after another transmission joined it in its hang), only the burst's part is discarded, and what joined is judged by timing, not by whether it was classed yet: a transmission that started after the burst ended (its track's close, or its last report when the close is not in yet) and is still on the air is never refused with the burst, even before anything classes it.

It gets a recording of its own from its onset (the receiver's IQ buffer reaches back about 2 s, its pre-roll never reaching into the burst), which the usual rules then keep only if it is analog FM voice. If that recording cannot start at once (no free slot or CPU) and the buffer no longer reaches the onset, it starts later and its file is marked cut (`source-lost`). A transmission that overlapped the burst keeps the recording only if it is voice itself (a snapshot classed it analog FM, or the recording's own audio did while it was on the air): then the files overlapping that voice are kept with the burst in them, because voice is never discarded with a digital signal, but no file of the burst alone, and the recording ends at the voice's end (audio already written past it stays); one with no such evidence is discarded with the burst.

A voice that had already ended when the evidence came, after the burst, is kept with the files from its start. A decode of the channel that names no transmission (a channel decoder's), made after the joined voice's onset, cannot be told from a decode of that voice: the voice is refused too. The decision is `refused:not-analog` before a recording starts and `discarded:not-analog` after; a file being written is cancelled. A decode found only once the transmission ended, at its file's finish or hold, is `discarded:late-non-voice` (below).

A decode that arrives once a file is already being finalized does not discard it, and a file already finalized stays (an analog recording cannot be deleted automatically yet).

#### Known digital or paging channels

Beyond one transmission's air time, the recorder also reads what is known about the discovery at any time, and about the other discoveries on the same channel (same frequency key, up to 8). This never refuses a recording outright; the evidence sets how much the recording must prove.

**Strong:** a decode of a pager or data protocol that has channels of its own (POCSAG, FLEX, APRS, AIS, ACARS, VDL2, ADS-B) on the discovery itself or on any of those channel partners, made in the last 24 hours: the prior belongs to the channel, not to one discovery. A pager channel keeps one discovery per capcode, so a page lands on its own capcode's discovery while the discovery a recording is tracked on can show a page a day old; every capcode on the channel comes from the same transmitter, so the newest page of any of them counts.

A quiet night does not turn a pager channel into a voice channel: the channel stays strong for 24 hours after its newest page (each new decode restarts the 24 hours), and analog voice proven on the channel (below) ends it at once. Besides the decodes the discoveries show, the scanner remembers in memory the newest decode placed on each discovery and the newest decode of each protocol per channel (same frequency key, whatever the source), so a page counts for every discovery of its channel whichever capcode's discovery it landed on, including a new capcode's discovery from its first transmission, before it has any channel partner of its own, and one first heard on another source.

That memory is rebuilt after a restart, the first time a channel is read, from the decodes the channel's discoveries keep on their transmissions (their last 256 each, up to 64 discoveries), so a page made an hour before the restart still counts for its 24 hours. A recording that starts before its transmission belongs to any discovery (a new capcode's first page, still waiting to be admitted) reads no prior then; once it belongs to a discovery whose channel is strong, each of its files needs speech over a CTCSS tone, as for a transmission that joins under a strong prior (below), or ends with `discarded:known-non-voice`.

A decode older than 24 hours, or one with no time, is only suspect (below). Only pager and data decodes get these 24 hours: a digital voice, ISM or LoRa decode on the channel never makes it strong. On such a channel a new recording starts as a shadow that writes nothing unless its own audio carries speech over a standard CTCSS tone (the own-audio class described under "What is recorded"); otherwise it ends with `discarded:known-non-voice` when its track closes or its shadow window runs out.

A snapshot reading `analog-fm` does not lift that requirement: a POCSAG burst can read as analog FM. The same holds for a transmission that keys up on the channel while the prior is strong and joins a recording already running there (in its hang): from its pre-roll on, each file of it needs that tone too, or it ends with `discarded:known-non-voice`; a file that started before it is judged as before. A **digital channel** is strong too: the discovery itself (not a channel partner) carries a digital voice decode (DMR, NXDN, YSF, P25 phase 1, dPMR), a digital voice sync hint with checked content (a DMR hint with verified talkgroup and source), or a `digital-unknown` candidate, dated within the last 30 minutes, and at least a third of its transmissions (4 or more counted) read as a class that label's protocol is sent as: `tdma-ms` or `fsk4-12k5` for DMR; `fsk4-12k5` for YSF, P25 phase 1 and NXDN96; `fsk4-6k25` for dPMR and NXDN48; `fsk4-12k5`, `tdma-ms` or `fsk2-wide` for a `digital-unknown` candidate. (These follow the classifier's class hypotheses; D-STAR, read `gmsk-narrow`, never makes a digital channel, because a weak analog voice reads `gmsk-narrow` too, and for the same reason `fsk4-6k25` does not count for a `digital-unknown` candidate.) Its own decoder and its own spectrum both call it digital, so an analog over there needs speech over a CTCSS tone, as on a pager channel.

DMR sync hints with no checked content (dsd-fme found DMR sync but verified no talkgroup and source) make a digital channel too in two cases: at least a third of the transmissions (4 or more counted) read `tdma-ms` alone, since TDMA bursts are DMR's own structure and analog FM never reads as them; or that third reads DMR's classes and such hints came from at least 2 different transmissions of the discovery within the last 30 minutes (an older hint is not counted), so one false sync on an analog channel that reads `fsk4-12k5` does not bar it, while a DMR channel that syncs over after over does.

Any other sync hint with no checked content (a dPMR one, for example), a label older than 30 minutes or with no time, or a share made of another protocol's classes is only suspect. The scanner reads these labels from every transmission the discovery keeps (its last 256), of any age, not only from the one label the discovery shows: a later hint with no checked content does not hide an earlier checked one. The bar lapses 30 minutes after the discovery's latest digital evidence: a transmission with a digital label (a decode, a sync hint, a `digital-unknown` candidate) or one whose spectrum voted `tdma-ms`.

A plain `fsk4-12k5`, `fsk4-6k25`, `fsk2-wide` or `gmsk-narrow` vote never refreshes it, because a weak or low-deviation analog voice reads those too: a channel with one old DMR decode and fresh 4FSK-looking overs only is barred for 30 minutes after that decode, then held rather than barred. A DMR channel whose overs keep reading `tdma-ms` stays barred even when identify no longer probes it and its last decode or hint is hours old. (A class a decode or the channel tier backs counts separately, as a suspect prior, below.) A **TDMA channel** is strong on its spectrum alone, whatever its label: its stored class is `tdma-ms`, at least 4 of its transmissions voted `tdma-ms` and they are at least half of its votes, and one of them (or other digital evidence) is within the last 30 minutes.

A discovery read only as `fsk4-12k5`, `fsk4-6k25` or `gmsk-narrow` with no decode stays suspect, because a weak or low-deviation analog voice reads those too; its files are held, and the content check below does not apply to them. Analog voice proven on the channel ends this at once (below): an analog tone or analog voice proof releases the bar while it is among the last 256 transmissions the discovery or any other discovery on its channel keeps (up to 64 discoveries read, newest heard first), so a PMR446 channel shared with DMR446 records untoned voice again once identify has heard voice on it, until 256 newer transmissions push that proof out.

**Suspect:** a decode of a digital voice protocol (DMR, NXDN, YSF, dPMR and so on) on the discovery or a channel partner, a digital class that a decode or the channel tier backed on 2 different transmissions of the discovery within the last 15 minutes (one misread transmission does not count, and the mark lapses 15 minutes after the older of the last two), a digital class read from the spectrum alone, a `digital-unknown` candidate, or a digital voice sync hint with no decode.

These never stop a recording. A digital voice decode alone (a channel partner's, or the discovery's own while its spectrum does not read FSK) is never strong because analog FM and digital voice share channels: PMR446 shares channels with DMR446, mixed-mode repeaters and shared business channels carry both on one frequency, and the scanner often keeps both kinds of over on one discovery. An ISM decode (an rtl_433 sensor) or a LoRa decode (Meshtastic) is only suspect for the same reason, on the discovery itself too: LPD433 voice with no tone shares the 433 MHz channels with sensors, and LoRa shares the 433 and 868 MHz channels with voice.

A file finished under either kind of evidence is held for 26 s before it is finalized (identify answers a new signal within 3 s of queue wait, 8 s for a probe slot and a 15 s probe timeout). Only a decode of that file's own signal discards it (`discarded:late-non-voice`), at the file's finish or when the hold ends: a decode that names the recording's first transmission, or one that names no transmission and is stamped at or after the file's onset.

Not when another transmission with voice evidence (a snapshot classed it `analog-fm`, or the recording's own audio did while it was on the air) joined the recording and was on the air in that file, such as an analog reply in a pager burst's hang: that file is kept at once, as on the air, because the voice cannot be separated from it. For this, for the content checks below and for a channel whose trials never heard voice, a joined transmission of the same discovery (or of a co-channel discovery linked to it) does not count as such a voice: on a busy channel a long recording joins many of its own bursts, and a snapshot that reads one `analog-fm` is only the channel's own spectrum.

When a new call starts a separate recording while the previous call’s audio is still draining, the recorder skips the hold on the earlier file and still checks privacy before saving. A reply that cannot start a recording during that time still fixes the earlier file’s end, but the file remains eligible for the hold. Otherwise the hold ends early, the file judged on what is known at that moment, as soon as another track is reported on the channel, because a discovery shows only its newest decode: a decode of that later over (a DMR user keying up after the analog over, the next page) would hide the file's own decode or be mistaken for it.

Without such a decode the file is finalized, unless its audio clearly measures as no speech: the **content check** (`discarded:not-speech`). It applies only where the digital evidence is more than a spectrum: when the file's own transmission carries a DMR sync hint (checked or not) while DMR hints that read a colour code or carry checked content (verified talkgroup and source, or a talkgroup), or DMR decodes, are on at least 2 other transmissions the discovery keeps (on at least 3 when the file's own transmission carries no hint, each of those hints made within the last 30 minutes: dsd-fme syncs on only some overs of a DMR beacon, which reads only suspect, while older hints may belong to a DMR user gone from a frequency analog voice now uses) (of any age when the file's own transmission carries a hint; a bare sync with neither does not count however recent, because a real DMR channel's syncs read its colour code while dsd-fme's false syncs on a weak analog voice read none) and a third of its transmissions (4 or more counted) read DMR's classes, because a DMR channel that syncs over after over is not untoned voice even hours after its last hint, and the check itself keeps speech; under a strong prior made by a pager or data decode, by a TDMA channel, or by a digital channel with a digital voice decode or a sync hint with verified talkgroup and source made within the last 30 minutes (or older, while its transmissions keep reading TDMA); under a digital class a decode or the channel tier backed (above); or when the discovery itself carries a digital voice decode or a sync hint with verified talkgroup and source made within the last 30 minutes.

It never applies when the only evidence is a class read from the spectrum (`fsk4-*`, `gmsk-narrow`, ...), an ISM or LoRa decode, a `digital-unknown` candidate, a sync hint with no checked content (unless it is on the file's own transmission of such a DMR channel, above), or a channel partner's digital voice decode, because untoned analog voice lives on those channels. Nor does it apply to a file its own audio classed (speech over a CTCSS tone, checked over the whole file without the tone's share and gap rules, which a voice's pitch can break), or to a roll-over file of a classed recording.

That holds on a digital channel made only by a `digital-unknown` candidate or by DMR sync hints with no checked content: identify labels a channel `digital-unknown` whenever every digital trial ends without sync and nothing was heard, and dsd-fme can sync on noise, so a weak analog voice reading `fsk4-12k5` can make one. Such a channel is still strong for a new recording (it needs speech over a CTCSS tone), but a file a snapshot classed there is held, then kept, unless it measures as clear noise (below).

It reads the file once, from the audio written: over each 3 s window, the spread of its level in the 312 to 1 500 Hz band (speech rises and falls with its syllables and pauses, data and noise stay level), and the share of its 32 ms frames that repeat at a pitch of 80 to 400 Hz above 312 Hz (so a CTCSS tone does not count). A file of at least 3 s whose every window spreads less than 8.5 dB and whose pitched share is under 20 % is discarded at its finish, held or not: the FM-demodulated buzz of 4FSK, GMSK and fast 2FSK data, and the noise of an open squelch, which no decode may ever name.

Measured on synthetic signals (not recordings) through the demodulator, data and noise spread at most 3.5 dB; synthetic speech still spreads 12 dB at a carrier-to-noise ratio of 5 dB in 12.5 kHz (about 8 dB at 4 dB, below the FM threshold, where some speech is discarded), and hard synthetic speech (1 to 1.5 kHz peak deviation, a syllable envelope only 30 to 50 % deep, no pauses) at least 10.2 dB at 5 to 10 dB. Real data signals spread more than synthetic ones, so the bound leaves less than 2 dB on the voice side; it leans towards keeping.

Under every other digital prior (a class read from the spectrum, a `digital-unknown` candidate, a sync hint with no checked content, an ISM or LoRa decode, a channel partner's decode) a stricter bound applies, for clear noise only and never borderline audio: a file of at least 8 s whose every window spreads less than 6 dB, whose pitched share is under 10 % and with no burst of 96 ms or more (three frames in a row 6 dB or more over the median level of their window: a word) is discarded too.

That bound leaves at least 4 dB to the hardest synthetic speech at a carrier-to-noise ratio of 6 dB or more (10.2 dB) over 12 s; a shorter file holds only one or two windows, and the hardest synthetic speech at 5 dB measures as little as 9 dB over 8 s (8.1 dB over 6 s, 7 dB over 3 s), so a file shorter than 8 s is never discarded by this bound. A single word or sparse speech on a quiet carrier (a word of 0.3 to 0.5 s, or three or four over 10 s) fills too little of a window to spread it, but every such synthetic voice the spread misses has a burst of at least 128 ms and is kept, while synthetic data and noise that the envelope bound would discard have bursts of at most 32 ms (a carrier near the FM threshold bursts up to 128 ms but is kept by its range).

One synthetic voice can measure as clear noise at any length and be discarded under these priors, the one accepted exception: speech at only 500 Hz peak deviation at 8 to 10 dB. Its audio is at about the level of the demodulator's own noise (an audio SNR near 0 dB: FM gains audio SNR with the square of the deviation, and 500 Hz gives about 14 dB less than the 2 400 Hz voice cases), so nothing in the audio tells it from noise. Very short words (under about 0.25 s, "yep") at a carrier-to-noise ratio of about 10 dB may measure a burst of only 2 or 3 frames and can still be discarded under these priors.

Open-squelch noise a listener confirmed on a real channel measured 3.8 to 6.8 dB over its 151 files (5.3 to 5.6 dB for its 120 s files) and never bursts, so 92 of its 108 files of 8 s or more are discarded and the rest kept (its 43 shorter files are kept too). A file between the two bounds is judged only where the digital evidence is backed (above). A file with its own CTCSS tone, classed by its own tone, a later file of a classed recording that ran past the file length limit (it continues a voiced over), on a channel with analog voice proven or with no prior at all, shorter than 3 s or, under the weaker priors, shorter than 8 s, shared with a joined voice, with speech anywhere in it, or steady but pitched (a tone, slow 512 Bd paging) is never discarded by it; a TDMA burst train is not steady either (the TDMA channel rule above bars those).

It costs 0.5 to 2.4 ms of a core per second of audio. A held file keeps its recording slot, so a source holds one file fewer than it may record at once (below, "Recordings at once"): one at the floor of 2, up to five at the ceiling of 6, so one slot always stays free for a new recording. Holding another file, a later file of the same recording, a shutdown, or any new track that finds every recording slot of its source taken also ends the hold at once, unless that track is a shadow on a channel with a strong prior (known not to be voice), which waits for a slot.

The ended file keeps its slot until it is written, so no other recording is pushed out for the new track meanwhile; the new track waits a snapshot or two (`refused:slots`) and is then recorded from its onset (the pre-roll ring covers the wait), whether it is classed `analog-fm` or still unclassed (a weak voice, or one only its CTCSS tone will class). On a busy channel the next track usually ends the hold before identify can answer, so a digital over misread as analog FM is kept there when no decode of its own signal arrived by then.

A digital over with no decode at all is still not kept as voice: a track with a digital spectral class starts as a shadow that no snapshot classes, and without speech over a CTCSS tone its own audio never classes it, so it ends with `discarded:unclassed`; and a decode of its own signal made while it is on the air discards it at once. Voice always wins: a file whose own audio carried a CTCSS tone is never held or discarded. A voice that a snapshot classed is discarded only by a decode of its own signal, never because of the channel's other transmissions.

Only a recording no snapshot can class, a shadow on a pager or data channel, needs the tone. A channel where analog voice was heard (an analog tone or analog voice proof on any of its observations, or an analog label at `classified` or more) has no prior: its files are never held, and never discarded because of the channel's decodes or classes, but a decode of a file's own signal (above) still discards that file. Known limits: an analog voice with no CTCSS tone on a channel where a pager or data protocol was decoded is not recorded, because nothing tells it from the data signal (DCS is not detected).

Nor is one on a digital channel (within 30 minutes of its latest digital evidence) before identify has heard analog voice among its last 256 transmissions. A digital over is kept the first times it is misread as analog FM, before identify has a digital label for the channel or while its spectrum reads FSK on fewer than a third of its transmissions; a 4FSK class read from the spectrum alone, with no digital label, only holds files, because a weak analog voice can read the same, and its steady buzz is kept too (the content check at 8.5 dB applies only where a decode, a verified hint, the channel tier or a strong prior backs the digital evidence; without that only clear noise under 6 dB is discarded).

The first burst on a fresh pager channel is kept when nothing marks the channel yet (no decode, and a stored class of `analog-fm`); with a digital stored class it is held, and its decode discards it. When the bursts come faster than identify answers (the next one keys up in the first one's hang, before the first decode lands), the burst on the air when that decode lands is kept as well, because it joined the first one's recording as a transmission read as voice; every later burst is not.

A pager channel stays strong for 24 hours after its newest page; after a longer silence the next burst is only held, kept unless its own decode discards it. A clean stop ends every hold first, so a held file is judged and kept. If the process crashes while a file is held, that file's operation never finished: boot recovery cleans it up like any interrupted recording (the file is lost), or quarantines it, kept but not listed, when a discovery already lists it or the store's ownership table was full.

At most one file per source, finished up to 26 s before the crash, is exposed this way. A file is never deleted after it is finalized, so a kept, exported or listed recording is never touched.

**Closing limits.** Unclassified calls closing in one event-loop turn share 15 ms to recover and assess the last audio. The recorder checks the time after each 25 ms slice and before assessment. Once the budget is spent, it discards and counts any remaining unclassified calls in that turn. Discarding an unclassified call leaves the next call’s pre-roll available up to the previous file or a privacy exclusion.

#### Where a file starts and ends

It starts `hold.preRollMs` (300 ms by default) before the onset, read back from the IQ ring. If the ring no longer holds that (more than 50 ms of it is missing), the file starts later and its observation recording is marked `cut` (`source-lost`). It never starts before the end of the channel's previous file or the epoch start. It ends `hold.hangMs` (2 s) after the last activity. If the receiver engine goes away during a call or its hang, the recorder ends the call immediately and discards the recording if privacy reports are incomplete.

A transmission on the same channel (within 5 kHz) that starts less than `hold.hangMs` after the previous one continues the same file. At or after the hang boundary, a new call starts a separate recording with its own observation, discovery association, transmission links and tone evidence. This applies while the previous file is still being written. If all slots are busy, the reply can take the previous call’s place while that call drains.

The recorder allows one such extra session per source. The earlier call still counts against the CPU budget until it returns its reservation. If the source is already over its limit or the CPU budget is exhausted, a later report can retry, but a short call can end first. If a later call is encrypted or opted out, the privacy check still covers each recording separately, including its pre-roll and hang. A retune or a new source stream ends the file (observation recording `cut`).

A file cut by a retune ends no later than the retune's command position, the last sample of the old tuning (or at the new epoch's start where the engine does not report the command position), so none of the hop's settle is in it; a voice hang that would end inside the settle therefore ends at the command too, cut by the retune, not complete, and a voiced recording not classed yet whose file ends there this way parks for its close like any retune-ended one (up to 2 s of stream after the new epoch's start) and is written when the close classes it `analog-fm`.

The recordings list labels such a cut `scanner-moved` only when a joined track was still on the air at it (still open at the cut, or last reported at most 1.05 s before it: the engine reports an open track about once a second); when the transmission had ended earlier and the cut took only its silent hang, the list reports no cut. A retune that stays pending longer than the IQ ring allows (the ring less 1 s: 2 s with the default 3 s ring) ends a file not yet read up to its command position there, before the ring overwrites what the file still needs; a file already read up to it waits for the retune to start.

The recordings list reports each file's cut (`scanner-moved`, `duration-rollover`, `source-lost`, `shutdown`) and its part in a split transmission (`cut`, `part`, `parts`, see API.md). A file reaching 120 s continues in a new one; the new file is admitted once the previous one is written, so a roll-over never needs a third recording slot (its audio waits in memory meanwhile, within the 60 s bound). Missing input of more than 1 s in total (a ring overrun on a loaded host) ends the file as `source-lost`; a shorter gap is written as silence.

Decisions wait 1 s for late track reports, so audio reaches the disk about 1 s behind the air. At shutdown, open files that pass the privacy check are kept with cut `shutdown`, and files still waiting for their slot are written before the scanner stops.

**Audio.** NFM with 750 µs de-emphasis and a 300 Hz high-pass (4th order) that removes a CTCSS sub-tone from the file. A standard CTCSS tone heard during a file's own transmission is attached to the observation as analog tone evidence (`proof.tone.ctcssHz`, proof kind `analog-tone`) when that file is written, if a snapshot classed the recording `analog-fm` (never for a recording classed only by its own audio, or kept over a late spur, image flag or wide reading); each file is judged on its own audio.

#### Limits

The storage caps, `minFreeDiskMb` and `maxAgeDays` apply as to every scanner recording; a recording refused at admission leaves no file, and is tried once more from the observation's next snapshot (a second refusal is final; a retried file that lost its start is `cut`). The demodulator costs 33 ms of a core per second of signal at 1.024 Msps and 49 ms at 2.4 Msps on a Mac at load average 7.5 (59 and 71 ms at load average 56). The voice check adds one filter chain per recording (four biquads per 8 kHz audio frame, whatever the IQ rate): the file's voice gate until it is voiced, then the per-transmission voice meter the sweep's voice hold reads (both run on the same audio only while a voiced recording's next file, after a 120 s roll-over, waits for its own gate); a recording that never sounds like voice runs no meter.

A recording not classed yet, or classed only by its own audio, also runs the speech test of that class (three biquads per frame, a histogram per 50 ms frame, and for each frame that rises and falls like speech one pitch autocorrelation of up to 81 lags over at most 380 samples, about 31 000 multiply-adds, stopped at the first lag that is periodic enough): measured in one synthetic run of 60 s at load average 41 to 51, 1.3 to 2.0 ms of a core per second of audio for speech and 2.7 to 4.2 ms for noise that rises and falls (every lag searched), at most two such recordings per source.

That speech meter is fed the judged audio of each shadow not classed yet (nothing is written before a class), at the content checks' own figure of 0.5 to 2.4 ms of a core per second of audio per unclassed shadow, at most two per source; it stops at the shadow's class. Measured in one synthetic run on a Mac at load average 5 to 6, with 1 and 2 voiced recordings at 1.024 and 2.4 Msps: the meter costs 0.34 to 0.53 ms of a core per second of audio per recording (before this change, with the gate and meter both filtering and a block allocated every 100 ms: 0.43 to 0.64 ms), 0.004 to 0.007 ms per audio judging step, about 75 a second per recording (0.005 to 0.008 ms before), about 1 % of the recording's 38 to 50 ms per second; it allocates nothing per slice or block.

**Recordings at once.** Each source has 2 recording slots, rising to at most 6 when the measured CPU allows it. The same-channel handoff above can leave one additional session finishing. Both files count toward the store limits. The budget's slots are floor(0.25 × `cpuBudgetCores` × 1000 / (50 + 9 × Msps)), at least 2 and at most 6 (3 with the default budget of 1 core at 2.4 Msps, 4 at 1.024 Msps; 6 with 2 cores at 2.4 Msps); a budget whose slots are the floor (0.5 core at 2.4 Msps: floor(125 / 71.6) = 1, so 2; 0.1 core) stays at 2 whatever the CPU reads.

Each recording reserves its cores in the shared CPU budget (about 0.06 to 0.07 cores each), so a budget too small for the second waits for it (`refused:cpu`) rather than exceeding the budget. A recording above the budget's slots starts only while the shared budget keeps one probe's room free beside it (0.6 cores: an offset probe and the dearest probe decoder), so the recordings the CPU allows past the slots never keep a probe or live audio out: with the default 1-core budget and nothing else holding cores, 4 at once at 2.4 Msps and 5 at 1.024 Msps (6 need 1.11 cores at 2.4 Msps, 1.04 at 1.024 Msps); past that it waits (`refused:cpu`).

Six is the store's ceiling per source: 8 analog recordings at once over all sources less 2, so a second source always keeps 2 while the first records 6 (the floor of 2 is guaranteed for a second source only: with three sources, one at 6 and one at 2 hold all 8, and the third records nothing until one of them ends), and the store's room for recordings in flight (8 operations under its inventory bound, 8 full files under the recordings quota after a retention pass) covers all of them.

The channel tier's recordings (no CPU gate) keep the store's floor of 2 per source. Above 2 the recorder asks the measured CPU (the decoder efficiency gate's latest reading of the core's own CPU against its capacity, and of the host's CPU): only while it reads `calm` does a source go past 2, by as many recordings as fit in the smaller of two rooms, the cores left under the CPU guard (`cpuGuardPercent`, of the capacity) less the core's own use now, and the cores the host leaves under the guard ((guard − host CPU) % of the capacity: a host at 84 % of an 85 % guard leaves 0.08 of 8 cores, less than one recording, however idle the core is), at 0.10 cores each at 1.024 Msps (0.11 at 2.4 Msps: the measured whole cost below, not the budget's chain estimate), up to 6.

A reading without a host CPU figure gives no room past 2. That room belongs to the reading and is shared by every source: recordings started past 2 on any source spend it, so one reading never lets more start past 2 overall than it has room for, and a new reading measures again. The core's gate names each reading by its sample time, so its next sample (2 s later) is a new reading even when its figures are the same; a reading without a sample time is named by its figures, and samples with equal figures then share one room (the cautious side).

Under CPU pressure (the core's own CPU over the guard, or the host busy, with or without a reading of the core's own CPU) the limit goes back to 2 for new recordings, never below; recordings already running are never stopped, and a new one waits (`refused:cpu`) until the source is under the limit again; without a fresh reading (no gate, a host without its own CPU reading, such as a native run on macOS, or a reading that does not parse) the limit is 2 (`refused:slots`).

The gate samples every 2 s and a reading stays fresh for up to 6 s (`EFFICIENCY_STALE_MS`), so recordings started since it are not in it yet: they spend its room as above, and the ceiling of 6 bounds the slots. A source over its limit after a shrink (6 running when the reading turns busy) keeps them all: a new voice neither stops one (no eviction, no held file ended early) nor starts, it waits. Over all sources the store holds at most 8 operations (one source at 6 and another at 2 take them all).

A new voice that would need a ninth normally waits for another snapshot (`refused:slots`). While all eight operations are busy, a new track already classed `analog-fm` leaves local shadows in place. A reply taking over a slot can buffer its audio for up to 60 s, just like a shadow classed while all 8 operations are busy. The recorder can then write the whole file when an operation becomes available, even if the transmission has ended. A recording that rolled over at 120 s has priority.

Next comes the new file that has waited longest. A file waits at most 60 s for an operation (on the core's monotonic clock, so a wall-clock step never moves it): past that it is dropped (`discarded:store-backlog`) and its audio freed. At most 8 new recordings (the store's overall limit) wait at once; a ninth is dropped the same way, a new shadow on a source whose operations are all held waits (`refused:slots`) while 8 already wait, and a waiting file counts as held, so a new voice never starts ahead of it.

A recording's own next file is never dropped for that limit: it keeps the operation its recording gave up, so a new file begins only while the recorder's operations plus those waiting next files are under 8, and at most 8 of them wait. At most 16 recordings wait in all, each holding at most 2 files and 60 s of audio (1.92 MB including the tone samples), up to 30.72 MB of samples in all. The store's count per source counts too: a source whose 6 operations include a channel-tier recording makes a wideband file wait rather than be refused.

Measured on synthetic signals (JS demodulator, a Mac at load average 7 to 16): each recording adds 0.06 to 0.10 cores (its track, demodulator, voice checks and WAV write) at 1.024 Msps; 4 and 6 overlapping voices were all recorded whole, with the event-loop delay p99 (4 to 13 ms) and the recordings' backlog (at most 0.6 s) as with 2; with a host CPU hog the limit fell to 2 within one sample, the 2 recorded voices stayed whole, and it came back to 6 once the host was calm (measured before the host's room and the probe's room above were added).

Recordings held in memory count. Each recording also reserves its estimated cores (0.059 at 1.024 Msps, 0.072 at 2.4 Msps) in `cpuBudgetCores`, the budget probes and live-audio trials share, so recordings, probes and live audio are bounded together; a recording that does not fit waits for the next snapshot. The work runs on the main thread in slices of 25 ms of signal (about 1 ms each, 1.8 ms at most on the loaded host), as many per event-loop turn as fit in 2 ms (at least one).

When a slow event loop lets a recording fall behind the live signal by more than the IQ ring less 1 s (less half the ring on rings under 2 s; 2 s with the default 3 s ring), the turn keeps demodulating until it is back within that bound, so a busy core delays a recording instead of losing it.

**This catch-up is an explicit exception to the 2 ms main-thread rule** ([PERFORMANCE.md](../PERFORMANCE.md) rule 2): losing the recording is worse than one long turn. It is bounded per event-loop turn across all recordings: one grant a turn, to the recording closest to falling out of the ring, of at most its margin of signal (1 s; half the ring on rings under 2 s). Every other recording stops at the 2 ms budget that turn and catches up on a later one, so two recordings never stack.

A catch-up turn is therefore at most about 1 s of signal: about 60 ms of main thread at 1.024 Msps and 71 ms at 2.4 Msps on the loaded host, only while a recording is about to lose audio. Measured on a Mac at load average 55 to 60 with two recordings a full ring behind: the first turn caught up one of them (0.9 s of signal) while the other ran one 25 ms slice, and the next turn caught up the other; a warm catch-up turn of 0.7 s of signal took 47 to 49 ms, and the process's first one, before the JIT warmed up, took 106 ms (2.4 Msps) to 238 ms (1.024 Msps).

A stretch of the ring that holds no IQ (overwritten, or a gap from dropped samples) costs no demodulation: the recorder steps through it 25 ms at a time in the same turn, never skipping readable IQ between gaps, and inserts silence; more than 1 s of consecutive missing signal ends the file (`source-lost`). A recording whose start has already left the ring starts at the ring's oldest sample (observation recording `cut`).

#### Room for the next recording

An analog recording is admitted only while the recordings quota (`storage.maxRecordingsMb`) still has room for one more full file (1,920,044 B of audio plus 16 KiB of operation metadata). Retention starts on room for two and then frees more. The trigger: the quota counts as full once the recordings plus the space reserved by recordings in flight come within two full files (2 × 1,936,428 = 3,872,856 B) of it, not only once they pass it.

Once full, the pass removes removable recordings oldest first (by file time), analog recordings and the other recordings (digital voice; probe recordings are always kept) in one order, and keeps going until the recordings plus the reserved space are at least the eviction target under the quota: the larger of eight full files (8 × 1,936,428 = 15,491,424 B) and 2 % of the quota, at most a quarter of the quota: min(max(15,491,424 B, ⌊quota / 50⌋), ⌊quota / 4⌋).

For the default 512 MiB quota that is 15,491,424 B (2 % would be 10,737,418 B, a quarter is 134,217,728 B), so a full store drops to about 15.5 MB under it; from a quota of about 739 MiB (774,571,200 B) up, 2 % is larger (1 GiB: 21,474,836 B). The quarter applies below 4 × 15,491,424 = 61,965,696 B (about 59.1 MiB): an 18 MiB quota (18,874,368 B) frees 4,718,592 B, not 15.5 MB. Below 15,491,424 B (about 14.8 MiB) a quarter is less than the two-file trigger; the pass removes while the trigger holds or the target is not free, so there it stops two full files under the quota.

A quota under two full files (3,872,856 B) keeps the trigger on even over an empty store, so every pass removes every removable recording; under one full file (1 MiB, say) every analog recording is also refused. The trigger is checked once before the first removal, so a pass that starts full runs to the target even when its first removals are age expiry. A store without analog operations, or before its analog inventory is ready (recovery still running), trims its other recordings only to the quota itself.

A store between the trigger and the target is left alone, so a store that keeps filling loses several old recordings at once every few recordings instead of one per recording. While recordings are in flight, their reserved space counts too, so a pass may clear up to about n more reservations below the target with n recordings in flight (n is at most 8: about 15.5 MB). Kept, held, quarantined and unresolved files are never removed for room, nor are the other recordings written in the last 10 s; analog recordings have no such recent hold, so the newest analog file can go when nothing else is removable.

An analog admission that finds too little room makes its own before it is refused: it removes up to 8 removable finished analog recordings itself (only analog recordings: digital voice, probe and other recordings are left to retention), noise-like first (kept as a noise sample by older versions, kept at once with admission facts the noise rule actually measured (a whole 3 s level window, or a noise branch named) under 10 % of its frames pitched and no speech heard, or a file from before keep reasons were recorded, with neither a keep reason nor admission facts), then other ones, then voice-like ones (kept for its own tone, a tone heard, or 10 % of its frames pitched or more), the oldest keep first within each, and checks once more.

A chosen file that turns out kept or uncertain in its own removal turn is skipped for the next one; at most 8 such skips and 8 removals, so at most 16 removal attempts per admission. It is refused for the quota's bytes only when no removable recording is left, removing one failed, 8 were not enough (the next admission removes the next 8), or recordings in flight took the room it freed before its second check. It follows retention's rules (kept, held, quarantined, unresolved, of an unknown owner and in flight are never removed), reads the operator's Keep as it is at that moment (a discovery kept since the last pass holds its files, checked again just before each removal), and removes nothing before the first retention pass after a start (it fails closed until that pass has run).

A recording being written holds only its own files: the older recordings of the same discovery (a channel that is always on, say) are removed for room like any other. Age expiry (`maxAgeDays`) is unchanged. Retention also removes analog recordings oldest first while the store holds 4,088 analog operations or more (8 under its limit of 4,096, one per recording that can be in flight), only as many as bring it back under 4,088, so that limit never refuses for good either; when the operations retention may not remove (kept, held, quarantined, unresolved, or being written) are 4,088 or more on their own, it removes none for the count and logs one `storage-cap` warning (and one info line when there is room again).

A recording refused for the quota's bytes or for the operation limit asks for a retention pass at once, and so does a recording admitted with less than one more full file of room left under the quota or fewer than 8 operations left under the limit, so a store that keeps filling frees room before the next transmission is refused: at most once every 30 s, and not while the last pass found nothing it may remove for that shortage (for the bytes: unless the analog recordings changed since that pass, a recording finished say; a refused, aborted or cancelled recording is no change), instead of waiting for the 5 min maintenance pass.

The metadata size bounds share the refusal code `storage-cap` but do not ask for one. Each refusal's error code is logged at info (`Wideband analog recording refused by the store`, at most once a minute per code; a storage-cap refusal also names `cap`, `bytes` or `count`, and each is logged on its own).

#### Channels whose trials never heard voice

A channel the spectrum calls analog FM can carry nothing but noise (an open squelch, a carrier keyed with no audio) that passes the voice gate. When identify's analog FM replay trials of the discovery ran 10 times or more and did not hear voice, that is fewer than 2 trials heard speech or a CTCSS tone, or 2 % of the trials or fewer did (counting the heard trials of the discovery and of co-channel discoveries linked to it against the discovery's own trials: 1 or 2 heard of 146, or 1 of 20, is still no voice; 3 of 146, 2.05 %, or 2 of 50 is voice; one stray noise burst that happened to look syllabic does not clear a channel) (a trial that holds a run of 3 or more consecutive speech-like 50 ms frames, syllabic index 0.3 or more, counts as heard whatever its own outcome, at any audio level; scattered frames do not, so a weak, distant repeater whose trials keep failing is never caught by trial count alone), and no analog voice was proven on the channel (an analog tone or voice proof among the last 256 transmissions of its discoveries, or an analog label at `classified` or more), a finished file there is kept only when its own audio shows speech, at any length: the level of the 312 to 1 500 Hz band spreads 6 dB or more over a 3 s window (8 dB or more for a file of 8 s or longer; a shorter file is measured over its whole length, from 0.512 s), at least 10 % of its non-gap 32 ms frames (frames not mostly exact zeros) are pitched, or it has a burst of 96 ms or more (a word); otherwise it ends with `discarded:not-speech` at its finish, under any prior.

These are the bounds of the clear-noise check above, without its 8 s floor, and with a higher spread bound for a long file: two noise files of 9.8 and 13.5 s on such channels spread 6.5 and 6.7 dB with almost no pitch and no word-long burst, while every synthetic voice case that is neither pitched nor bursty spreads 10 dB or more at 8 s. Measured on synthetic signals through the demodulator (the lowest of every 0.5 s cut): plain speech at a carrier-to-noise ratio of 5 dB or more passes from 1 s (6.5 dB at the least), hard speech (1 to 1.5 kHz peak deviation, a 30 to 50 % syllable envelope, no pauses) at 5 to 20 dB from 1.5 s (6.3 dB at the least, or pitched), a single word or sparse words on a quiet carrier by their burst; open-squelch noise, 4FSK data and an unmodulated carrier at 10 dB or more spread at most 5.3 dB with no burst.

Noise a listener confirmed on two real channels (eight files of 2.9 to 35.5 s) spread 2.8 to 5.6 dB, under 2 % pitched, no burst; real voice on the same receiver spreads 28 dB or more. Known limits: a 1 s over of hard speech at 5 to 10 dB, anything under 0.512 s, or an over of 8 s or longer at only 500 Hz peak deviation at 8 to 10 dB (its audio sits at the demodulator's own noise level) can be discarded there; a short burst of paging data reads as pitched and is kept.

A later file of a classed recording past the file length limit (120 s) gets the same check there, so a continuous noise carrier is not kept one 120 s file at a time once its first file failed; elsewhere such a file is never content-checked, though the noise admission below still applies to it. A file with its own CTCSS tone, classed by its own tone (a later file of a recording its tone classed included), or one shared with a joined voice of another discovery is never discarded by it (a joined burst of the channel itself does not count, nor does a joined transmission the discovery store does not know: one never stored, retracted as a spur or image, or already pushed out of its discovery's last 256); a discovery whose analog trials, with those of the co-channel discoveries linked to it, heard voice by that count, a channel with analog voice proven (a co-channel analog proof or an analog label at `classified` or more), and a fresh channel (fewer than 10 trials) are not affected.

#### Noise admission (provisional)

Starting with the first file on each channel, the recorder sends unpitched noise to [noise quarantine](#noise-quarantine) at the end of the file. This includes channels with past voice calls, newly discovered channels and parts of a call split at the 120 s file limit. Restarting the core does not change the decision. Set `scanner.admission.enabled: false` to turn off noise admission.
- **How the recorder recognizes noise.** It measures the original audio before onset trim in 32 ms frames, ignoring frames that are more than half exact zeros (gaps filled with silence). It measures audio levels from 312.5 Hz to 4 kHz to exclude hum and sub-audible tones. Fewer than 40 measured frames cannot trigger noise admission. With 47 to 93 frames (about 1.5 to 3 s), it checks one partial window for hiss. From 94 frames, it checks 3 s windows stepped by 1.5 s, including a window ending on the last frame.
  - **Hiss** has a level spread under 10 dB (90th minus 10th percentile) and a 10th percentile above −25 dBFS in every window. No burst lasts four frames (128 ms) or longer.
  - **Very loud short files** of 40–46 measured frames can go to quarantine only with no pitch, less than 5 dB of spread, no burst of three frames or longer, a 90th percentile above −8 dBFS and a 10th percentile above −20 dBFS. This check applies only to files already being recorded.
  - **Limit.** At 47–93 frames, fluctuating static with a spread of 10 dB or more can stay in Activity because it fails the hiss test and is too short to check for data buzz.
  - **Data buzz** requires whole windows. In every window fewer than 40 % of the loud frames (within 10 dB of its 90th percentile) are pitched and the 90th percentile is less than 10 dB above the median. The loudest window’s 90th percentile must exceed −11 dBFS. This branch spares strong speech (at least 94 frames, 15 dB of speech-band range and 5 % pitched frames) with at least 10 % pitch on 16 or more quieted frames. If most pitched frames concentrate their periodic power in one or two tones, as in keyed identifiers or touch tones, that exception does not apply. Both branches require fewer than 25 % pitched frames overall.
- **Which files go to quarantine.** On any channel, the file must match one of those branches, have fewer than 10 % pitched frames overall, and lack both a 300 ms quieted run and pitch in at least 10 % of its quieted frames (measured from 16 such frames). A quieted frame or 20 ms block has high-frequency energy, measured by the audio’s second difference, at least 8 dB below the 90th percentile block level. A run requires 15 consecutive quieted blocks. A decoded CTCSS or DCS tone or a tone that classed the session exempts it. A joined observation’s own decode, tone or measured voice protects the file.
- **Indexed overlaps.** Eight or more quieted 20 ms blocks in any gap-free 300 ms interval protect the overlap, even with no detected pitch. Without that majority, two cases can still go to quarantine if the audio meets the noise tests above.
  - A full window (at least 94 measured frames) with zero pitch over the file and no burst of three frames or longer can qualify even without the very loud level below.
  - A spectral classification alone can lose its protection once the joined observation has settled without voice, tone or decode. This requires a loudest 90th percentile above −8 dBFS, less than 5% pitch overall, less than 10% pitch in the quiet and loud frames and no consecutive pitched frames.
  - While a joined observation is open or its trial, replay or recorder tone is pending, the recorder can hold a candidate for up to 26 seconds. It checks again on release and protects an unresolved indexed overlap. If the proof lookup is unavailable the older overlap protection stays in effect. A transient observation missing from the store cannot exempt it. A decode of the file’s own non-voice signal still takes precedence.
- **Other checks still apply.** On a channel without proven analog voice, the existing whole-window check can still reject hiss or data buzz with fewer than 25 % pitched frames, even if the stricter check above abstains. That check still spares any joined voice of another transmission. For written files it also spares pitch on at least 10 % of quieted frames, or a quiet run with at least 5 % pitch overall.
- **Short replies.** A weak or short call surrounded by static can go to [reversible noise quarantine](#noise-quarantine), particularly when the recorder cannot confirm a tone. In a synthetic example at 4 dB carrier-to-noise, a 240 ms reply quieted only four frames and had no consecutive pitch. With a settled negative observation it went to reversible quarantine. With proof pending it survived the wait, but stopping the machine during the 26-second hold can lose the unfinished file on recovery. An earlier call on the same channel no longer protects that reply. The synthetic calls in the interference tests are unpitched stand-ins made from 40 steady tones. They contain no speech or pauses, so the number sent to quarantine cannot tell you how often the recorder misses speech.
- **Finding a missing call.** Check quarantine promptly. Each `Analog file discarded as noise` log line includes the operation ID, discovery, frequency, prior strength, branch (`noise` or `data-buzz`) and measured levels, pitch shares and burst length.

#### Facts of a kept file

When the recorder keeps an analog file, the store writes a small `facts.json` (at most 2 KiB) beside the file's receipt in its operation folder (`.analog-operations/<operationId>/`): why the file ended (the cut and the recorder's finish code), its speech reading, the recording admission's measured numbers when the recorder passes them, the discovery and observation it was kept for, its frequency, start, end and duration, and the sub-audible tone the recorder heard over the file's activity.

`noClearVoice` says whether the file has no clear voice, from readings the recorder already has at the end of the file: no 300 ms quieted run, pitch in under 10 % of the quieted frames and under 5 % of all frames. It is absent when it was not measured: older files, a file classed by its own tone, a digital signal. The web app uses it to show such recordings quietly. It only describes the file: a weak, distant voice can read true, so it never decides what is kept, discarded, quarantined or removed from a full store. The facts file is about 20 bytes longer with it, which counts towards the space recordings use, and a WaveKit older than 2027-01-01 cannot read a facts file that has it: going back to an older version needs the state copy made for that version.

The file detectors take the low-frequency samples paired with the audio sent to the writer, inside the activity span. They skip both the trimmed head and any unwritten tail, including a joined signal cut off after a late decode. The shadow class and discovery proof can measure provisional audio earlier. Neither supplies the file’s tone. The file detectors finish after the last write. For joined calls the last confirmed DCS code wins, even if it occupied only part of the file.

The tone comes from the recorder's own per-file CTCSS bank and DCS decoder, both fed the same 300 Hz low-passed audio: a DCS code confirmed by three consecutive identical 23-bit words in at least 0.75 s of analysed audio (standard codes only, read the way the live path reads them, so an inverted 023 reads as 047 normal; it wins when both answer, since three identical 23-bit words by chance are far rarer than a CTCSS bin a DCS code's line spectrum can feed), else a CTCSS tone the bank settled on, else `No tone heard` (null) only when the bank analysed at least 2.75 s (ten half-second blocks hopped by 250 ms) and the decoder at least 0.75 s of the file's own audio, no block voted for a tone or leaned on one (its best tone at least 3× the next and 0.325 of the band, or 0.1 of the band in two consecutive blocks on the same tone: a tone too weak under noise to vote), no two consecutive DCS words matched (of any valid code: a clean code outside the standard set, which is never reported, still reads absent) and the DCS word hits stayed at chance (fewer than 2, or fewer than one per 3 s analysed; noise hits a valid word about once per 13 s, a DCS code too broken to chain two words many times a second), at least ten of the bank's blocks were quiet, and at most 2 of its blocks were not (a keying edge and a squelch tail, whatever the file's length: a share of a long file's blocks would admit a short toned burst; a third non-quiet block reads not determined); a file kept for its own tone, a shorter file, a file with fewer quiet blocks or more loud ones and anything tone-like that did not settle leave the tone absent (not determined).

Audio missing from the source (an input gap the file fills with silence) is analysed like audio, so the file's keep, class and admission decisions count it, but it is marked: a block holding any of it is never quiet, and a file with any reads absent, never `No tone heard`. No vote and no lean alone prove nothing: a voice pitch or noise in the sub-audible band can keep a tone under it from voting or leaning in every block (modelled: a tone at 250 Hz of deviation under a gliding pitch at 2-4 times its level never voted).

A quiet block is one whose band power (the bank's band measure, about 40-400 Hz) is at most a fifth of the weakest tone ruled out and whose raw power is at most 25 times it. The weakest is 254.1 Hz at 250 Hz of deviation: the discriminator maps 5 kHz to full scale, the 750 µs de-emphasis (0.641 at 254.1 Hz) is followed by ×4 and the 300 Hz low-pass takes it to 0.890 (1.0 dB), an amplitude of 250 / 5000 × 4 × 0.641 × 0.890 = 0.114 and a power of 6.51e-3, so the band ceiling is 1.30e-3 and the raw one 0.163.

Such a tone alone puts at least 0.86 of its power in the band measure, 4.3 times the ceiling, so a toned block is never quiet; and added to a quiet block it would have voted (at least 0.85 of the band, at least 4.6 times the next tone, at least 3.8% of the raw power, against 0.65, 3 and 1%). Ten quiet blocks, not one, so a tone keyed off for a moment (a squelch-tail turn-off) or a short fade cannot decide it. A quiet block proves only that the tone was off during that block: a tone hidden under speech in the loud blocks, then dropped for a carrier hang (a repeater that stops its CTCSS at the end of an over), or a toned over joined to an untoned one, leaves ten quiet blocks beside many loud ones, so the loud blocks must be few too.

The 2: blocks end every 2 000 samples (250 ms) and only complete ones count, so a keying edge in the first 250 ms lies only in the first block and a squelch tail in the last 250 ms (150-250 ms is typical) only in the last; a burst in the middle touches up to 3 blocks, so a file under 30 blocks (7.75 s) with one reads absent. A toned block is never quiet, so a tone at 250 Hz of deviation or more reads null only if it filled at most 2 blocks (heard for under 1.25 s, in a file of any length).

Speech or noise in the sub-audible band makes its blocks loud, so a voiced recording almost always reads absent: `No tone heard` means a carrier with (almost) nothing in the sub-audible band, such as a kerchunk or an open carrier held 2.75 s or more. A roll-over part is judged only on the audio its own detectors analysed, never on the tail carried into it. By chance a quiet 6 s untoned file reads absent instead of null about 8% of the time (two chance DCS hits), a 30 s one about 0.01%.

Known limits of null: it does not rule out a non-standard tone under 67 Hz (33-64 Hz are not checked), a tone set under about 120 Hz of deviation at 254.1 Hz or about 80 Hz at 67 Hz (measured through the recorder chain, a toned block stays loud, never quiet, down to those levels), or a tone on only within the allowed loud blocks, and a file that joins two stations' overs within the hang is judged as one. A non-standard DCS code whose word is a rotation of a standard code's word reads as that standard code, as on the live path (645 reads 526).

The DCS decoder adds about 0.0004 cores per active recording (its any-valid chain adds a few integer operations per bit, 134.4 a second, and no table lookup). It is written once after the keep, atomically; a failed write leaves the file without facts and changes nothing else. Recordings show it as the item's `facts` ([API.md](../API.md)); it is never listed or counted as a recording, and retention, eviction and deletion remove it with its file.

A file discarded as noise gets no facts file: its quarantine sidecar below holds the same numbers. Reading a file's receipt costs one more small open for its facts file (at most 2 KiB); a file still without one is read again only while it is under 5 minutes old, as a late receipt is, so a skipped write is not retried forever.

#### Copies (ghosts)

A strong signal can reappear, weaker, on another frequency at the same time: an intermodulation product of two strong signals, or an image. When the recorder keeps two analog files that overlap in time on the same source and tuning (by at least 5 s and 80 % of the shorter one) and carry the same audio (their speech envelopes correlate: r ≥ 0.6, and z ≥ 6 with the sample count corrected for how smooth both envelopes are), the weaker file (by its strongest SNR in whole dB, then the earlier start) is marked a **copy** of the stronger one only when it has evidence of its own: it sits where a third-order product of two strong signals heard over it lands (`intermod`), or off the raster of the band plan range covering it (`off-raster`, after the source's learned frequency correction is subtracted, on the same rasters as discovery placement, and only at least the larger of the raster's tolerance and 4 kHz, the centroid tolerance, from the nearest channel of every raster there: on a 12.5 kHz raster a centre 3 125 to 4 000 Hz from a channel gives no evidence, from 4 000 Hz it is off; a 6.25 kHz raster never gives it).

A level difference alone is never evidence, a frequency no scan range covers gives none, and two on-raster channels with the same audio (a repeater and its input, a simulcast) are never linked by the raster alone: only an intermod product of two stronger signals heard at the same time can link them (the weaker sits on 2·f1 − f2 of two of them, or it and another weaker channel heard over it at an SNR of at least 20 dB, like a parent, sit symmetric around a stronger one and are at least 100 kHz from it, so a weak unrelated carrier that happens to sit there never links two files).

Intermod evidence links the weaker file only to a file that is one of the signals the product came from: either of f1 and f2, or either signal of the symmetric pair: the stronger one at its centre, or the other weaker channel, which is the stronger one's mixing partner (each at the centre it settled on over the file, within the product's tolerance, 4 kHz or four FFT bins). A weaker real channel that lands by chance on a product of two unrelated strong carriers is never marked a copy of its simulcast twin.

Flat or unvoiced audio (a bare carrier, open-squelch noise, a lone tone) and files with under 5 s of usable audio are never compared. Files classed digital are never fingerprinted; files classed by their own tone or speech are. A copy always names the original it was compared with directly; two originals are never merged. Marking only writes a small mark, `<scanner.storage.dir>/copies/<operationId>.json` (by default `<stateDir>/scanner/copies/`), outside the analog operation folders; the scanner loads the marks once at start (removing the marks of files no longer there and any leftover `.tmp`) and keeps them in memory.

If reading a mark fails, the scanner retries once. If both attempts fail, the file appears without its copy label until the scanner can read the mark on a later start. The file stays on disk, is still listed and shown with its `copy` chip (`GET /api/recordings` with `copies=false` leaves it out, a Kept copy never; the web app does that only under **Hide copies**: until copy marking is proven on real recordings, copies are marked, not hidden), plays, downloads and expires like any recording, and the mark is reversible: if the original is deleted, a stronger original arrives or the link no longer holds, the copy is shown again.

Fingerprints are held in memory for about 146 s per source (at most 64 files), so files across a restart or further apart are never linked. The counters are in the recorder's status (`copies`, see [API.md](../API.md)). Known risks: a weak, off-raster true signal carrying the very same audio (a cross-band link) is marked a copy, and so is the weakest channel of an evenly spaced three-channel simulcast when it sits on 2·f1 − f2 of the two stronger ones; both stay listed with their `copy` chip unless **Hide copies** is on.

Rolling back to a core older than copies needs nothing: that core never looks in `copies/` and reads every file as an original; the folder can be removed by hand, or is used again after an upgrade (marks of files deleted meanwhile are removed at that start).

#### Privacy before saving or noise quarantine

The wideband recorder waits for reports through one second after the last sample. After a retune or stream restart, it still waits out the remaining time for encryption reports. It skips pre-roll through a known encrypted or opted-out transmission within 5 kHz of the recording frequency. If the saved audio overlaps one, even in the hang or at a frequency the reported centre moved through, it discards the whole file. It cannot cut out audio already written.

Every saved or quarantined file must fit within a continuous run of complete analysis blocks from one visit. A missed transfer or processing fault leaves a hole even if the worker catches up. Pre-roll starts no earlier than the first analysed frame of the run containing the call. A hole before that run can shorten pre-roll. The recorder trims queued audio to whole demodulation slices at the end of analysis, even when the hang finished just before a retune.

It discards the file if any unchecked audio remains. A gap in the ring alone can still be filled with silence when analysis covered that interval. If a worker restart loses the final reports, unresolved files from that visit are discarded even on a later clean shutdown. Rounding outwards at cuts and combining old reports when history fills can discard extra speech. A file is discarded if its reports are still incomplete after two extra seconds or its receiver engine is removed or replaced before clearance.

On orderly shutdown the recorder accepts final reports and can save clear speech in progress. It discards unresolved files. An overlapping encryption report or recording opt-out can still withdraw a noise file while its writer closes or the move to quarantine is pending. This check cannot guarantee radio isolation or recall a file after the operation settles. An abrupt shutdown can leave temporary audio on disk.

#### Pre-roll and onset trim

A file opens `hold.preRollMs` (300 ms) before its track's start, and the detector reports a track up to about 0.85 s before the FM carrier quiets, so the head of a file can hold over a second of loud open-squelch static. Before its first write the recorder measures the head (the pre-roll plus 1 s, at most 2 s) in 20 ms blocks of high-frequency energy (the audio's second difference) and finds the onset: the first block at least 10 dB under the first 60 ms that stays so for 100 ms.

It then trims the static to 150 ms before the first quieted block after the static (at least 10 dB under it; the onset or earlier, so a sound between a first quieting and the held onset keeps its start), never more, and only when the head starts with at least 200 ms of steady static (within 4 dB) that ends at most 200 ms before the onset, so a file that opens on voice keeps its first syllable. A file with a filled input gap or one that lost its head (`source-lost`: the ring no longer held its start) is not trimmed, and a roll-over part (it continues a voice) is neither trimmed nor faded.

A file's first write waits until that whole head is buffered (up to 1 s, 0.3 s at the default pre-roll, past the usual 1 s write holdback, once per file) or the file ends. Every other file's first 20 ms are faded in (a raised cosine), trimmed or not. Known limit: a sound with the static's high-frequency level right before the first voiced sound (a long fricative such as "sss" or "fff") reads as static, so only its last 150 ms are kept; the 150 ms kept before the first quieted block is always the stretch closest to it.

A decode made during the trimmed head still counts as the file's own (the decode check and the snapshot class read where the file opened), and a join inside the trimmed head is judged against the first written sample, so a file whose joined signal is still on the air there is dropped as empty. A voice that is not quieted at its start (loud high-frequency content within 10 dB of the static) is not trimmed. The file's `startedAt` is its first written sample, and the `Analog file kept` log line carries `headTrimmedMs` (0 when nothing was cut); the receipt and the facts sidecar do not (a core rolled back to before the trim reads them unchanged). The measure is one pass over at most 16 000 samples per file (about 0.06 ms of CPU measured on a loaded host).

#### Noise quarantine

This discard is reversible.

While the noise bounds above are provisional, a file discarded as noise is not deleted: its audio moves to `quarantine/noise/<YYYY-MM-DD>/<operationId>.wav` under the scanner storage directory (`scanner.storage.dir`, by default `<stateDir>/scanner`), dated by the UTC day it was discarded, beside a small `<operationId>.json` sidecar with the operation, discovery and observation ids, the time, the frequency, the prior strength, the branch that fired (`branch`) and the measured numbers above (sidecars written before a field existed lack it).

It still counts as `discarded:noise` and its operation still ends `aborted`. The folder lies outside `recordings/`, so no recordings list, player, download, link, keep, retention or delete route ever sees these files, and they do not count toward `maxRecordingsMb`. The quarantine has separate limits of 7 days, 500 MiB including sidecars and 20,000 WAVs. The oldest files go first. These are cleanup targets, so a write can temporarily take the folder over a limit.

At 150 files an hour, the byte limit arrives well before seven days. Five-second WAVs fill it in about 43 hours and 120-second WAVs in about 1 hour 49 minutes (8 kHz, 16-bit mono at 16,000 bytes/s). These estimates are upper bounds before sidecars. Quarantined files cannot evict recordings through the recordings quota. They do use disk space, so leave room for the quarantine above the free-space reserve (`minFreeDiskMb`). A new file still reserves recording space before its audio can be judged.

The folder is pruned at startup and after each new file, in the background; every day folder is checked, however many there are. A `.json` sidecar without its WAV, or any other file in a day folder, is removed once it is over an hour old. Deleting a discovery also removes its quarantined files (found through their sidecars), in the background; deleting many discoveries at once (a prune or an eviction) reads the sidecars once or twice for all of them, not once per discovery.

Stopping the core waits at most 2 seconds for that removal to finish; files a stopped removal leaves behind go when they are 7 days old. A file the recorder was still discarding as noise when its discovery was deleted is deleted, not quarantined. The quarantine is never copied into the pre-migration state backups (see Upgrade and rollback). If the move fails (a full disk, a permission problem), the file is deleted as before and a warning is logged.

**To recover a call**, match the operation ID from the log to its JSON sidecar and copy the corresponding WAV out of the quarantine folder to a folder you listen from (for example `cp <storage>/quarantine/noise/2026-11-22/<operationId>.wav ~/Music/`). Each WAV is a standard 8 kHz 16-bit mono file with a complete header, so any player opens it. One exception: a core stopped between moving a file and rewriting its header leaves a WAV whose header gives its length as 0 and no `.json` beside it.

Such a file plays as empty; open it as raw audio instead (signed 16-bit little-endian PCM, mono, 8000 Hz, skipping the first 44 bytes; for example in Audacity, File > Import > Raw Data with a start offset of 44), or rewrite its header with `tail -c +45 <file>.wav | sox -t raw -r 8000 -e signed -b 16 -c 1 - fixed.wav`. Copy it out before pruning or deleting the discovery. Copying it back into `recordings/` does not add it to the scanner's recordings.

#### Recorder decisions

Every decision the recorder takes about an observation has a reason code: `started` (a session classed `analog-fm`), `shadow` (a session started before its class), `classed` (by a snapshot, or by its own audio: speech over a stable CTCSS tone), `voiced` (the voice gate passed), `evicted` (its slot went to another track: to a track classed `analog-fm`, or, for a recording classed only by its own audio past its hold, to any waiting track; such a recording keeps its file so far, which still ends with its own decision; or, for a shadow not classed yet that its own audio can no longer class or whose observation already ended unclassed in an earlier visit, to any waiting track, nothing kept), `finalized` (a WAV was written), `refused:<why>` (not recorded) and `discarded:<why>` (audio was held and dropped without a file).

Refusals: `channel-owned` (the channel tier records it), `no-iq` (the source's IQ is not `U8_IQ`), `tuning` (the track is not of the engine's current epoch, or its tuning is unverified), `not-analog` (no `analog-fm` class and no shadow allowed: a burst, a definite other class (decoded or refined by the channel tier), or a band plan range without analog FM), `slots` (every recording slot the source may hold now is held), `cpu` (the shared CPU budget is full, or the source holds 2 or more recordings and the measured CPU is under pressure, so no more start until it is calm again), `unsupported` (a rate under 48 kS/s or an offset out of the window), `start-failed`, `encrypted`, `record-disabled` (no covering job records analog), `unclean` (edge, spur, image, truncated, too wide or unverified tuning; the decision's `unclean` names which), `store` (the store refused admission), `close-only` (classed `analog-fm` only by the snapshot that closed the track, while no recording ran for it: nothing is left to record). `slots`, `cpu`, `not-analog`, `tuning`, `no-iq` and `channel-owned` are retried on the next snapshot, except a `not-analog` for a discovery (or merge owner) decoded as a protocol that is not analog voice during the transmission, which ends the observation's recording. `encrypted`, `record-disabled` and `unclean` on a snapshot that has no recording yet are retried too: a later snapshot that is clear, opted in or clean may still start one; the same refusal of a recording in progress discards it and ends the observation's recording. `store` is retried once: the observation's next snapshot may start a new recording, and a second store refusal ends it (a store failure of a file that already finished or waits for its slot refuses that file only). `unsupported` and `start-failed` end the observation's recording.

Discards: `not-analog` (a definite other class before a snapshot classed it `analog-fm`, including after a class by its own audio; a definite digital class of its own track; or its discovery or merge owner decoded as a protocol that is not analog voice during the transmission), `not-speech` (a finished file on a channel with backed digital evidence whose audio clearly measures as no speech: the content check under "Known digital or paging channels"; or a file of a channel whose trials never heard voice whose audio shows no speech, above), `noise` (a finished file whose audio measures as noise in every window: the noise admission above), `known-non-voice` (a shadow on a channel with a strong pager or data prior, or a file of a transmission that joined a recording while the prior was strong, whose own audio never classed it: no speech over a CTCSS tone), `late-non-voice` (a finished or held file whose own signal a decode proved not voice after the transmission ended), `unclassed` (closed without an `analog-fm` class, a digital-class recording not classed within 12 s, or a file of a recording classed only by its own audio that fails that class over its whole length), `no-discovery`, `unvoiced` (8 s in the track without voice, 3 s for a digital-class recording, or a finished file that never sounded like voice), `too-short` (under 200 ms in the track), `source-lost` (the IQ ring overran before the file sounded like voice), `empty`, `buffer-full` (60 s held in memory), `store-backlog`, `write-failed`, `park-expired` (a retune-ended shadow whose close never came), `aborted` (the store did not finalize the file: a cancellation by this recorder or a deleted discovery, an observation merged away or retired, lost store authority, a stale commit, or a close or rename failure; the receipt fields above tell which) and `error`.

A `write-failed` is decided with the receipt too, so it carries the store's cause when the store had cancelled the file. Each decision about a recording (its start, class, voice, eviction, final decision, or the refusal or discard that ended it) is logged at info (`Analog recorder decision`, with the code, the source and the core's observation and discovery ids), at most 20 lines a minute: a recording costs 3 or 4 lines, so about five recordings a minute are logged in full and the log stays under 28 800 lines a day; past it the lines are counted and the next logged line carries `suppressed`.

A snapshot refused before any recording started for it (`not-analog`, `tuning`, `slots`, `cpu` and the other snapshot refusals) is logged at debug only (`Analog recorder snapshot refusal`), outside that limit, so a busy band's refusals never crowd a recording's decisions out of the info log. A refusal that repeats the observation's last decision (a snapshot retried while the slots stay full) is not a new decision, but it still attaches the discovery the snapshot now carries; an association first given by the closing snapshot is attached too.

Every recording that reached `started` or `shadow` ends with exactly one final decision per file: `finalized`, `evicted`, a `refused:` or a `discarded:` code (one refusal or discard of a whole recording ends all its files at once; a file whose finish was already asked for ends with its own `finalized` or `discarded:aborted`). `GET /api/scanner` reports `recorder`: the live sessions (`shadow`, `classed` or `voiced`, whether a file is being written, and how far the demodulator is behind the air in ms), parked sessions, the last 64 decisions about recordings (`recent`, about the last 12 to 20 recordings at 3 to 5 decisions each), the last 32 snapshot refusals apart from them (`recentRefusals`, so refusals never push a recording's decisions out), counts per code (a snapshot refusal counted once per observation and code, however many of its snapshots are refused; `refusalAttempts` counts each refused snapshot) and the suppressed log lines. `GET /api/scanner/discoveries/:id` reports `recorder` too: the newest decision about the discovery's observations and counts per code (the recorder remembers its last 256 observations).

Each file the wideband recorder keeps also logs one `Analog file kept` line (component `WidebandAnalogRecorder`) with its operation id (the WAV's name), why it was kept (`reason`: `own-tone`, `joined-decode`, `prior-none`, `final`), the prior's `strength` and `source`, the discovery whose folder holds it (`discoveryId`) and the frequency it demodulates (`frequencyHz`), whether the channel read as one whose trials never heard voice (`noVoice`, read for every file; null only when its trials could not be read), whether a joined voice of another discovery shared it (`joinedOther`), whether its own audio showed speech (`speechHeard`; null when it was not measured: a file classed by its own tone, or a later file of a classed recording past the file length limit), and the speech measure (`frames`, `rangeDb`, `periodicShare`, `burstFrames`), so an audit can tell why each file exists after the decision memory has moved on.

The kept file's `receipt.json` carries the same verdict for the recordings catalogue: `keptBy` (the reason above), `speechHeard` (true, false, or null when not measured) and `startedAt` (the wall time of its first sample, ISO; left out when that time is not a valid date); each is absent when the recorder gave none and on receipts written before them. An older core that does not know these members cannot read such a receipt: its startup recovery quarantines the recording (`receipt-unreadable`), which moves, renames and deletes nothing, and its retention keeps it; this version admits it again at its next start.

**With the channel tier.** When the channel-tier recorder owns an observation, this recorder stands down for it, and the channel tier does not start on an observation this recorder owns.

#### Recovery at startup

Each recording's operation folder (`.analog-operations/<operationId>/`, holding `intent.json` and `receipt.json`) is checked again at every start. A recording whose receipt says finalized, matches its intent, and whose WAV matches the receipt's size and header is admitted and plays as long as the discovery its receipt names resolves to a live owner: a discovery the record of listings names (its listers then decide its retention, as for any listed file, never the discovery whose folder holds it unless that one lists it too), else, when nobody is recorded as listing it, itself or the survivor of a merge (through its alias, including one re-attached at startup).

Its observation does not have to be stored any more, so a recording whose observation aged out of the 256-observation window, or whose discovery merged away, still plays through `GET /api/scanner/recordings/:id` and follows its owner's retention. A recording whose listers cannot be told (a failed lookup, or a folder whose listings could not all be recorded) is never deleted. Anything else is quarantined: no receipt, a receipt that is not finalized or does not match, media that does not match, or no live owner.

Quarantine is not stored anywhere; nothing is moved, renamed or rewritten, so a later start applies the same rule again, and a recording an earlier version quarantined is admitted at the next start if it qualifies. Each start logs the count, then one line per quarantined operation with its operation id, discovery id and a closed reason (`not-finalized`, `receipt-mismatch`, `media-invalid`, `prepared-mismatch`, `owner-unresolved`, `owner-not-admitted`, `unfinalized-listed`, `receipt-unreadable`, `inventory-unknown`, `authority-unhealthy`, `closure-uncertain`, `cleanup-failed`, `recovery-error`), at most 32 lines per start, then one line counting the rest.

Retention never removes a quarantined recording, whatever its age or the quota: it is kept and counted (debug line `Scanner retention kept quarantined recordings`) until a start admits it; only an explicit discovery removal under strict ownership removes it.

#### Crash leftovers

A recording's operation folder is built under a staging name (`.analog-operations/.staging-<operationId>/`) and appears under its own name only once its `intent.json` is written and synced, so a crash part-way through leaves a staging folder, never a half-made operation. Syncing a folder's entries is for durability only: a file system or sandbox that refuses it (`EINVAL`, `ENOTSUP`, `EISDIR`, `EPERM`, `EACCES`, `EBADF`, `ENOSYS`, `EOPNOTSUPP`) still records, and one warning per process gives the error code and which folder (`staging` or `operations`), no paths; any other sync failure refuses that recording.

A residue folder whose move keeps failing is searched for its WAV once, and again only when the number of folders under `recordings/analog/` changes. Every full inventory scan (at start, and at a retention pass that meets such a folder) that finds an incomplete folder holding no recording (a staging folder, an operation folder without `intent.json` as an older version could leave after a crash, or one whose `intent.json` cannot be read while it has no receipt; for those last two, only when no WAV of that operation exists anywhere under `recordings/analog/`) moves it into `.analog-operations/.set-aside/` and carries on: every other recording still plays and new recordings are admitted.

One warning line per scan that moved or deleted something gives the counts (moved, deleted, held); no names. A folder whose move fails stays where it is, harmless, and a later scan tries again. Past 32 set-aside folders the oldest are deleted, but only folders still proven to hold intent metadata alone (at most 16 KiB each, so at most 512 KiB for those); a folder changed since (an extra file, a symlink, unreadable) is kept and counted in `setAside`, which can then exceed 32. `GET /api/scanner` reports `analogOperations: { setAside, lastReason }` as long as any folder is held in `.analog-operations/.set-aside/` (`setAside`: folders held now; `lastReason`, for the last one moved since the start: `staging-residue`, `missing-intent` or `invalid-intent`, absent when none was moved since the start).

It stays while the folders are held, across restarts: to clear it, stop the core, check the entries under `.analog-operations/.set-aside/` (each should hold only `intent.json` or `intent.tmp`), delete them, and start the core again. Anything that cannot be proven free of a recording (a receipt, a partial WAV, an unknown file, a symlink) is not moved: recordings stay unavailable until it is resolved, as before. Admitting and settling a recording read only that recording's own folder, so they take the same time however many recordings are stored: the core keeps its inventory of operation folders up to date as it changes them, and each retention pass (every 5 minutes) reads every folder again, without holding up recordings, so a change made from outside the core (a file added, removed or edited by hand) is seen there: an unexpected one makes new recordings unavailable from that pass on, exactly as at a start.

#### Upgrade and rollback

Revision 2 keeps the v1 snapshot layout and takes the usual one-time backup
of an existing revision 1 installation before allowing writes. Earlier readers
can still parse small files of this layout, but cannot load files past their
string or heap limits. A core that checks revisions opens newer state read-only.
For rollback, restore a verified compatible copy using the steps below. Keep
any older `discoveries.json.invalid-*` files with their matching journals and
recover them on separate copies. Check for later edits before using a recovered
copy. Never shorten the snapshot to make it fit.

**Before changing a stored format**, raise `SCANNER_STATE_REVISION` in
[`state-backup.ts`](../../src/core/state-backup.ts). The marker covers the whole state
root, including station, decoder settings, recording Keeps and every scanner file.
This includes changes to journal payloads, database schemas and sidecars even when
their own version numbers stay the same. Give a new store a named version constant.
Append the new revision and its complete set of versions and writers to the
[format table](../../tests/unit/repo/state-formats.test.ts). Keep released rows unchanged.
The source check recognizes literal tags and named version constants. Register other
encodings explicitly and test their readers and writers.

At startup the core checks the marker, takes the existing pre-migration backup step,
then syncs the temporary marker and checks the stored marker again before replacing it.
A newer marker or a read error at either check keeps the core read-only until restart.
After replacement, the core syncs the directory and its
parents before opening the first state writer on a fresh install. A marker or its
temporary file alone does not establish a populated store. These starts retry the whole
path, so WaveKit must be able to list and sync every parent of `scanner.storage.dir`
even if the empty directory already exists. An established store needs only its own
directory synced on later starts. This order applies with scanning disabled too. If publication
fails, the core serves read-only until restart. A downgrade trusts this ordering and
does not scan the journal for format changes. The backup still covers only the scanner
directory and the recording Keeps file.

If the installed core reports [`state-too-new`](../DOCKER-RUNTIME.md#when-wavekit-says-a-newer-version-saved-the-state),
it skips migration, backup and cleanup. Leave the original marker in place.
The warnings below about an older core modifying newer files apply to builds without this check.

Upgrading loads the state an earlier version wrote as it is (see the record of listings above). Changes that kept the state format need their own rollback steps: [Rolling back across versions](#rolling-back-across-versions). Rolling back to an older core once this version has written its state needs the state directory from before the upgrade restored first. An older core cannot read this version's snapshot: it moves `discoveries.json` aside as `discoveries.json.invalid-<time>`, starts degraded from the journal alone, and drops every journal line in the new format, so it comes up with few or none of its discoveries.

Nothing is erased at that start: the moved-aside snapshot, the journal and the recordings stay on disk. But the older core no longer links those recordings to their discoveries: Keeps set after the upgrade are lost to it, the scanner cannot play them, and its retention then removes them by age like any unkept recording. So the only safe rollback is the state directory backed up before the upgrade: restore it first, and never start an older core on state this version has written.

This version and later ones take that backup themselves. Before changing the state, the core compares the format marker `state-format.json` in `scanner.storage.dir` with the format it writes, and when the stored format is older (or the marker is missing, as on state from an earlier version) it copies the whole directory to `scanner.storage.dir/.backups/pre-<old format>.<time in ms>` first, with a `backup.json` receipt; the copy includes the old `state-format.json` when there was one.

Protected installs leave disposable IQ captures and their temporary files out of the
backup. Only files eligible for the startup capture sweep are excluded by this rule.

The noise quarantine (`quarantine/`) is not copied: it is bounded discarded audio, not state, and a copy would take up to 500 MiB again and outlive its 7-day limit. The recording Keeps live outside that directory, in `recording-keeps.json` in the core's state directory; the backup holds a copy of that file in its `outside/` folder. Finished recordings, captures and scanner evidence (`psd.json`, IQ snippets and their sidecars) use hard links. WaveKit replaces these files by renaming a new file into place. Never edit them in place, because that would also change the backup. Other files use copy-on-write clones where supported or ordinary copies. If a link fails, the copy counts against the free-space margin below.

WaveKit builds one private copy in `.backups/.building`. It links or copies every
recording and evidence file, saves the list of link candidates in `links.json` and stores its SHA-256 digest in
`backup.json`. It flushes the files and folders before naming the copy
`.pre-<old format>.partial-<time in ms>`. Once that name is durable, WaveKit updates
and syncs the format marker. It then renames the copy to its final `pre-` name.
Writing can start once publication succeeds.

If the old marker remains after a stop, WaveKit starts again from the originals.
If you delete a recording by hand while WaveKit is stopped and the marker is still
old, the unfinished private copy will not preserve it on restart.
If the marker already changed, WaveKit checks the list digest and finishes the rename.
The recordings are already in the copy, even if a live recording disappeared in the
meantime. A normal start checks the inventory without walking the recordings.

WaveKit leaves older partials and copies with a missing or mismatched list digest in
place. It also treats older folders with `linksPending: true` or a leftover working list
as unverified, even under a final name. A `pre-` folder left without a receipt by
an interrupted cleanup also stays unverified and allows normal startup. An error
checking for or reading a receipt still pauses writes. Unverified folders never
count as a migration backup.
With an old marker, allow room for a fresh copy. With a current marker, saving and
normal retention can proceed. Preserve the originals separately if you need them.
Do not use a partial for rollback. Recovery assumes the contents of `.backups` have
not been changed or restored by hand.

Check [scanner status](../API.md#get-apiscanner) for `stateBackup`. If the backup check
or copy takes over five seconds, the log says `Preparing scanner history`. Listening and saving start together when it finishes.
After ten seconds without progress, startup continues read-only with `pending`. Wait for `taken` or `none` and restart
to enable saving. A failed check or copy reports `skipped`. WaveKit leaves the originals
protected and retries on restart. Live listening and spectrum remain available. Scans,
new recordings, saved edits, deletion, sweeps and automatic retention stay paused.

Check that the volume can leave 2 GiB free after copying and that the tree contains at
most 200,000 files. Check permissions on the state directory, `.backups`, each receipt
and all listed files. Preserve unreadable or receiptless backups separately before any
manual repair. A failed directory flush also pauses migration unless the file system
reports that directory sync is unsupported. Marker publication still requires sync
support in the scanner directory and, for new paths, its parents.

The storage report (`GET /api/storage`) does not count `.backups` in the `scanner-evidence` area. An older core also treats `.analog-operations/.set-aside/` and any `.analog-operations/.staging-*` entry as unknown and quarantines every recording. This version never removes `.analog-operations/.set-aside/` itself, even once it is empty, so before rolling back remove it and any staging folder by hand, or restore the pre-upgrade state directory.

Publishing a copy never removes another. After a clean load, WaveKit keeps the two
newest complete copies made with the new receipt and removes excess copies in creation
sequence order, oldest first. Clock changes cannot reverse this order. A tie at the
cutoff keeps both. Older backups and unverified partials stay outside this limit.

Ordinary expiry requires both 14 days and three clean loads on the target format.
A backup of the running format taken before a downgrade counts clean loads after
returning to that format. The same expiry applies to unverified partials with a usable
receipt. Without one there is no reliable expiry date, so WaveKit leaves the folder
for manual recovery. A failed cleanup of `.retired` is retried after a clean load.
It does not block saving.

The log records removal as `Removed an expired scanner state backup`.
Deleting a recording or evidence file from the scanner frees its space only after the last hard link
is gone. Before removing a completed backup manually, stop WaveKit and verify that
you have another usable rollback copy. Never delete a pending backup to free space.

To roll back, stop the core and [preserve the current state](#rolling-back-across-versions).
On the separate rollback copy, replace the scanner directory's contents with
the backup's, leaving out `backup.json`, any leftover `links.json` or `backup.json.*.tmp`,
`outside/` and the live `.backups` folder.
Include the backup's `state-format.json`. If the backup has no marker,
delete `state-format.json` on the rollback copy. Leaving the newer marker
in place would prevent a backup on the next upgrade.

Keep the current `recording-keeps.json`. An older copy would leave recordings
kept since the backup open to deletion by age or quota. Use the backup's
`outside/recording-keeps.json` only if the current file is lost. Follow the
remaining [rollback steps](#rolling-back-across-versions) that apply before
starting the older core.

A core that predates format markers ignores `state-format.json`. If you ran such a core on a separate rollback copy, remove the stale marker on that copy before upgrading it again. Backup expiry reads the system clock: a receiver whose clock runs far ahead before NTP sets it can age a backup early (the 3 clean loads still have to happen).

Rolling back across the receipt and channel fields (`keptBy`, `speechHeard`, `startedAt` on a kept file's receipt; `channel` on Activity rows) deletes nothing. An older core quarantines a receipt carrying them as `receipt-unreadable` and refuses to clean that file up, so the recording stays on disk; this version admits it again at its next start. Two more effects follow while the older core runs. Deleting a discovery that owns such a file answers an error and removes nothing.

Quarantined files are never retired by age or quota, yet their bytes still count toward the quota, so under quota pressure the older core retires other recordings sooner. It ignores `channel` on stored Activity rows. One loss is not undone: when an older core relinks a row (a recording link set or cleared), it rewrites the row's summary without `channel`. The `channelHz` and `discoveryId` refs and the stored record keep the channel, so channel queries still find the row, but its summary shows no `channel` until it is written again.

**Not recorded yet.** AM signals (airband) are not recorded: the recorder only demodulates NFM. Sources whose IQ is not 8-bit unsigned (`U8_IQ`; for example SDR++ sources sending 16-bit or float samples) record nothing: the recorder ignores every snapshot from them. Sources under 48 kS/s (the demodulation rate) record nothing either: such a track reserves no CPU and is not tried again. Both are planned follow-ups.

#### Store cost and recording ownership

Discovery matching searches a per-source, per-family index ordered by cached
median centre frequency. Per-job counts by confidence update incrementally.
Revision counters track changes without cloning and comparing whole records.

The scanner reads and writes `discoveries.json` in parts. The compact v1 JSON
object, journal numbers and retention windows stay the same. A file can now
exceed the runtime's single-string limit of about 537 million characters.
Each row must fit in 64 MiB of UTF-8. Invalid UTF-8, duplicate top-level keys,
oversized rows and incomplete files leave history read-only. WaveKit checks
each row and the end of the file before trusting the saved journal number.

At startup the reader checks an 8 ms deadline between rows and within long
scans. Restoring the store yields every 1,024 records. The validated rows,
restored records and indexes still need memory. Large rows can take longer
than one interval to parse. The first save and worker fallback capture sorted
row texts on the main thread, which can still pause reception.

The snapshot worker reads the committed file through an open handle, so a
later rename cannot replace the data it reads. Journal changes and removals
during reset count against the 16 MiB queue. If it fills, saves continue on
the main thread until the mirror is rebuilt. The worker heap limit scales
from 256 to 2,048 MiB with host memory. Both paths need space for a complete
temporary snapshot alongside the current file. If saves keep failing, the
uncovered journal can outgrow its size target.

Merges and evictions: when a merge drops a discovery into a survivor, the dropped discovery's folders stay in place and become the survivor's aliases (persisted). Past 64 aliases per discovery only aliases with no folder left on disk are released (the oldest first, warned as a count); an alias that still has a recording or evidence folder is never released. At startup, folders an older core released are re-attached to their survivor from the journal's merge alias listings, then from the observations listing their recordings; nothing moves, and a folder nothing traces stays in place and is never deleted by retention (both counts in one startup log line and in `GET /api/scanner` `folders`).

A recording a discovery lists in another discovery's folder (after a split or a merge) stays that discovery's even after its observation ages out of the 256-observation window, for analog and digital recordings alike. Retention, `recordingPath`, Keep and removal treat alias folders as the survivor's, and removing the survivor removes them too, file by file through the keep decision. A `maxDiscoveries` eviction removes the evicted discovery's folders like an age prune and sends `scanner:discovery` `deleted`; a discovery holding a kept recording is never evicted.

A scanner digital voice recording can be deleted with `DELETE /api/recordings/:id` in protected mode (see [API.md](../API.md#put-and-delete-apirecordingsidkeep-delete-apirecordingsid)).

Recording ownership: a recording file belongs to every live discovery that lists it (an observation of that discovery names its recording id), wherever its folder is. The scanner records each listing (the file and the observation) apart from the 256-observation window: every listing of a file in another discovery's folder, every listing by the folder's own discovery of a file that another listing already names, and every listing by the folder's own discovery of its own file once that observation leaves the window (so a discovery that lists the file later still finds the folder's discovery among its listers).

A merge moves the dropped discovery's listings to the survivor; a deleted discovery's listings go, and only its own, so a file another live discovery lists stays listed by it. An observation retracted for cause (its track turned out truncated, an IQ image or a spur) lists nothing any more: its own listings go with it, and every other observation's listing of the same files stays. Only a listing whose observation aged out of the window outlives it (each such listing is saved as aged). The rules:

- **No discovery's delete path reaches a file any other live discovery lists**: its delete, an age prune, a `maxDiscoveries` eviction, a fold into another discovery that is then deleted, and its own retention.
- **A listed file follows its listers' policy**: it is kept while any live discovery that lists it is kept, and aged or quota-removed only when every one of them would remove its own files. The discovery whose folder holds the file counts only when it lists the file itself: a Keep of that discovery does not keep a file only another discovery lists. A file nobody else lists follows its folder's discovery (the survivor, for an alias folder).
- **A folder that is marked, or whose owner the scanner cannot resolve, keeps every recording file in it**, at any depth, even a file whose listers are known (playback still goes through them).
- **Every unknown answer keeps the file.**

The record of listings holds up to 65,536 of them (two discoveries listing one file count twice; a file whose own listing left the window counts once, until the file is gone from disk). At the default recordings quota that is far more than the files on disk. When it is full, a new listing cannot be recorded, so its folder is marked instead (up to 4,096 folders, then every folder): until that folder is gone from disk, every recording in it counts as listed by an unknown discovery.

Nothing is lost; the folder is kept whole, and a warning line carries the counts. The maintenance pass drops listings whose file is gone, whose discovery is gone, whose observation (still in the window) no longer names the file, or whose observation is gone without having aged out of the window (it was retracted). Each deleter decides again for every file at the moment it removes it, with every listing, mark and owner as they are then: a listing, a mark, a split or a Keep that arrives while a delete or a retention pass is already running keeps the file.

No recording folder is ever removed recursively, at any depth: a removal walks it, decides for each file when it unlinks it (a file below the folder's top level is kept while the folder is marked), and removes each directory, bottom up, only once it is empty, so a kept file keeps its directories. Evidence folders (`evidence/<id>/`, which a recording id never names) are walked the same way. A digital voice recording moved in from a probe never replaces a file already in the folder (another discovery may list it): a name already taken there is published as `<date>_<time>_<n>_dup<k>_…` (up to 15 such names; past them the probe's file is dropped and the folder is left as it was).

This covers the scanner's own deleters, analog recordings included (a failed recording's cleanup in a marked folder leaves its file, quarantined); an explicit `DELETE /api/recordings/:id` is outside it. A change to more listings than one journal entry carries is written over several entries; the first marks every folder the later ones add to, under an id of its own, and the last clears only its own marks. A crash or a refused write after any of them restarts with every listed file still kept, even when two such changes interleave in the journal.

A change that never finished, or a mark released while such a change was written, can leave a folder marked after a restart: its files are kept, and the mark ends once the folder is gone from disk. A folder marked while a restart replays the journal (a listing the full record refuses there, or more than 64 such changes open at once) stays marked whatever a later entry writes about the marks; it is saved with them and ends only once the folder is gone from disk (past 4,096 such folders, every folder is marked).

A restart trusts an entry to have written the outcome of each listing only when the entry carries the current journal format marker; for any other entry, a listing the replay cannot record marks its folder. State written by an earlier version, which recorded one listing per file, loads as is: its saved listings stay listings, and an older journal entry that moved or dropped a file's one listing replays as an added listing and as no drop (the file is kept until the maintenance pass finds that listing stale).

Saved state from before listings were marked aged counts every listing whose observation it does not hold as aged, since it cannot tell an aged-out listing from a retracted one: such a listing keeps its file as before.

When every recording left is protected (kept, recent for a recording outside analog operations, listed by a kept discovery, in a marked folder or in a folder whose owner the scanner cannot resolve), quota retention frees nothing, and the recordings quota (`storage.maxRecordingsMb`) stays exceeded: it has no room left for the next recording (see Room for the next recording above), even while the recordings are still just under it. `GET /api/scanner` then reports `recordingsQuota` with the bytes retention would have to free for the next recording, one warning line names `storage-cap` when it starts (and one info line when it clears), and new analog recordings are refused with the receipt error `storage-cap` until it clears (each admission still removes what became removable first, see Room for the next recording above).

The state is measured after the pass's last removal, against what is removable then: when recordings admitted or finished during the pass used the room it freed and removable recordings are still left, the quota is not reported exceeded and another pass runs within 30 s. Analog admission counts the other recordings (digital voice, probes) from a walk at most 60 s old, refreshed in the background, and from each retention pass, so a file another producer wrote in the last minute may not be counted yet (about 1 MB per digital call).

Other writes (digital voice recordings, evidence, IQ snippets) are not held to the recordings quota at write time; they stop only at the free-disk threshold (`storage.minFreeDiskMb`, `disk-low`). To free room, remove a Keep or delete a discovery, or raise the quota.

#### In Activity

Each analog recording the scanner keeps for good appears once in Activity as a `recording-change` row linked to its file, discovery and observation. The core writes the row after any provisional hold. When the file is deleted later, the row stays and loses its link, usually within two to three minutes ([Recording links](../API.md#recording-links)).

Activity dates each part using the clock captured when the file opened.
Signal timing runs from the first to the last detected sample of accepted
tracks within the available input. A missing head and rejected tracks cannot extend the span.
Trimming static from the audio leaves detection times intact. A gap counts
only between detections in the same part. If no detection remains or the
recorder cannot keep the full track history, the part has no signal timing.

The core names a confirmed page or APRS packet from the recording's own observation
only within this part's detected span. A decoder can report a page after the
signal ends. The recorder allows no extra time because that could include
a message from the next part. A replay can still identify a closed file
if the decode time falls inside that span and the recorder heard no possible
speech, including a joined reply. Replay decoders give no position within
the capture. The entire gap-free capture must fit the observation and the
part's detected signal. Pre-roll before the observation can contain a previous
call, so a replay with that pre-roll cannot name the file. It still counts
as discovery evidence.
A 600 Hz preamble followed by a spread of frequencies consistent with 1 200 baud
data earns **Digital signal**, as can loud, flat bursts with low pitch and a quiet interval.
A 2,400 or 4,800 baud symbol clock can also earn **Digital signal**.
For each rate, the recorder projects the squared first difference of the
audio in 20 ms blocks. It searches within ±3 Hz in 0.1 Hz steps for the
longest run at one offset. Each sliding half-second must have coherence
of at least 0.5. Coherence is the squared magnitude of the sum of the
phase-corrected projections divided by the number of blocks times their
total power. The run must last at least one second including the first
window.

The recorder then checks every sliding 200 ms window in the file at that
offset. Windows with coherence of at least 0.5 cover all ten of their
blocks. A block is quiet if its level averaged in dB over a centred
100 ms window falls below −9.5 dBFS. Coverage is required for every quiet
block and every block overlapping a run of at least two consecutive
pitched 32 ms frames, even in loud audio. More than two uncovered blocks
in that combined set rule out the clock, and so does a single uncovered
block from a pitched run. A short unpitched reply can still be missed if
it leaves at most two such blocks. Checking the whole file lets
the same clock resume across a change in gain. The meter abstains at the
first sample beyond 180 seconds. Normal files roll over at 120 seconds.

A steady tone can produce a false clock at twice its frequency. The
recorder checks within ±1 Hz of half the measured clock in 0.25 Hz
steps. At 8 kHz sampling, doubling 2,800 or 1,600 Hz can produce the
same clock as doubling 1,200 or 2,400 Hz respectively. The recorder
checks those reflected frequencies with the opposite half-offset too.
It weights each block by the number of qualifying half-second windows
in the run that contain it. This reduces the effect of loud hiss at
the edges. A line carrying at least 28% of the weighted
audio power rules out both rates because harmonics can mimic the other
clock. A steady 2,400 Hz tone in hiss at a carrier-to-noise ratio of
up to 6 dB can still earn **Digital signal**. In a synthetic test with
a 1.3 s tone at 2,800 Hz and 30 dB surrounded by hiss, the reflected
line carried only 19.7% of the run’s power and the label still applied.
A decoded tone, sustained pitch, pitch on a quiet carrier or a known joined voice
can rule out the digital label. The recorder names a file only after
admission. A clock alone cannot identify a protocol.
A tone alone cannot identify a pager. **FM voice** requires changing levels and
pitch in the loud or quieted audio. If the file contains both a page and a
spoken reply, or the evidence is uncertain, it gets **FM transmission**.
Weak speech, short replies and data without a clear pattern can get that neutral
name. Older recordings keep their original names.

### Rolling back across versions

**Preserve the current state first.** Stop the core and disable automatic
restarts. Copy the complete state directory, including SQLite side files,
and any separate scanner, capture and recording directories. Preserve their
owners and permissions. Verify the copy before changing anything.

Run the older core on a separate rollback copy. Keep the newer installation's
files untouched. Restore the [state format backup](#upgrade-and-rollback) if
needed, follow the applicable steps below, then start the older core.
Returning to the newer state leaves changes made on the older copy behind.

**Keep refused calls private.** An older core can play or download native YSF
and D-STAR recordings that this version blocks. For example, it can accept a
linked call end with no encryption flag or let a `callClear` Keep override a
later linked report of encryption.

This version requires the newest indexed Activity link for that file to prove a
matching clear call. If no link is indexed, only a `callClear` Keep with a
matching entry in `recording-call-proofs-v2.json` can admit it. Editing Keeps
alone cannot close the gap.

Use a build with the current call checks, or keep all existing native dsd-fme
call WAVs out of the older core’s reach. **A pre-upgrade copy can already
contain these files.** After any restore and before starting the older core,
check the rollback copy and every directory its configuration can reach.

Move those WAVs to private storage outside the state directory, scanner storage
and every decoder recording directory. Include hidden `.wavekit-delete-*`
folders, whose WAVs startup can restore. Check each dsd-fme decoder’s
`perCallRecordingDir` (default `/app/decoded_calls`) and, for `output: wav`, its
`wavDir` override. Check where links and mounts lead. Keep the newer
installation’s directories disconnected.

Keep the current Keeps on the rollback copy, applying step 4 only for versions
that need it. Missing files still count toward Keep limits and can lose their
Activity links on that copy. Return to the untouched installation with its WAVs,
Keeps and proofs together.

The state format backup (**Upgrade and rollback** above) covers a change of the scanner state format. Four later changes did not change that format, so no backup is taken for them and an older core started on the newer state meets each one. Each needs its own steps, taken with the core stopped (`docker compose stop` or the equivalent). A core from after a change needs nothing for it. If the older core also predates a format change, restoring that backup replaces `journal/` and `.analog-operations/` too, so only steps 3 and 4 (operator data and recording Keeps, outside `<scanner.storage.dir>`) still apply. Below, `<scanner.storage.dir>` defaults to `<stateDir>/scanner` and `<stateDir>` is `WAVEKIT_STATE_DIR` (`/app/data` in the compose profiles).

1. **Facts sidecars (`facts.json`, since 2026-11-23).** An older core's analog store does not know `facts.json`. Its startup scan finds a name it does not expect in a kept file's operation folder and fails closed: the whole analog inventory reads unknown. Every kept analog recording is then quarantined (`inventory-unknown`), no new analog recording is admitted (`recovery-incomplete`), retention removes none of them, and deleting a discovery that owns one fails.

   Nothing is deleted. Before you start the older core, take the sidecars out of the operation folders. Delete them, and this version serves the files without facts after an upgrade, or keep them by moving them to a folder outside `<scanner.storage.dir>` (here `$BACKUP`). Save each block below to a file and run it with `sh <file>`, not line by line in your login shell and not pasted into `sh -s` (an interactive shell does not stop on the `BACKUP` check): it starts with `set -eu`, so the first failing command stops it, and it refuses to run while `BACKUP` is unset, empty or not an absolute path:

   ```sh
   set -eu
   : "${BACKUP:?set BACKUP first}"
   case $BACKUP in /*) ;; *) echo "BACKUP must be an absolute path outside the storage and state folders" >&2; exit 1 ;; esac
   cd "<scanner.storage.dir>/.analog-operations"
   find . -mindepth 2 -maxdepth 2 -type f -name facts.tmp -exec rm -f {} +
   find . -mindepth 2 -maxdepth 2 -type f -name facts.json | while read -r f; do
     mkdir -p "$BACKUP/$(dirname "$f")" && mv "$f" "$BACKUP/$f"
   done
   ```

   Operation folders are named by their uuid, so the names hold no spaces. To restore the sidecars after upgrading again (with the newer core stopped), move each one back only into a folder that still has its `intent.json`. The older core may have removed recordings meanwhile, and an operation folder holding only a `facts.json` makes this version's inventory unknown too:

   ```sh
   set -eu
   : "${BACKUP:?set BACKUP first}"
   case $BACKUP in /*) ;; *) echo "BACKUP must be an absolute path outside the storage and state folders" >&2; exit 1 ;; esac
   cd "$BACKUP"
   find . -type f -name facts.json | while read -r f; do
     d="<scanner.storage.dir>/.analog-operations/$(dirname "$f")"
     [ -f "$d/intent.json" ] && mv "$f" "$d/"
   done
   ```

   If the older core already started with the sidecars in place, stop it, take them out as above and start it again: its next start scans the folders again and admits the recordings.

   Copy marks (`<scanner.storage.dir>/copies/`, since 2026-11-24) need no step. They sit outside the operation folders, and an older core lists only the folders it knows (`.analog-operations/`, `recordings/`, `evidence/`, `journal/`), so it never opens a mark (its storage report only counts the folder's few bytes) and its inventory stays known. It does not update the marks either: it shows every kept file, copies included, and a mark whose recording it removes stays behind. After an upgrade again, the first recovery removes the marks of operations that are gone and loads the others, and a mark whose original is gone reads as no copy. Leave the folder in place; deleting it only drops the marks.

2. **Journal day parts (since 2026-11-24).** This version splits each day's journal into parts (`journal/observations-YYYYMMDD.jsonl`, then `observations-YYYYMMDD-0001.jsonl` and on). An older core reads only each day's first part. A change in a later part that no snapshot covers is not replayed, and the older core numbers its own changes again from the `seq`s it has seen, reusing the uncovered ones. Upgrading again before it writes a snapshot reports recovery as degraded. Once it writes one, this version treats those reused `seq`s as covered and skips the original lines in the later parts, so their changes are lost for good. A clean stop attempts to write a snapshot covering every journal line. A full disk can prevent that write. A crash, a kill or a power cut can leave the journal ahead of the snapshot.

   - Stop the newer core cleanly. In its scanner directory compare
     `jq .lastSeq discoveries.json` with the largest `seq` in **all** journal
     parts, including part 0 of each day. The clock may have gone backwards,
     leaving the highest sequence on an earlier day. With journal files present,
     run the following command and check both commands for errors.

     ```sh
     jq -n 'reduce inputs as $line (0; if ($line.seq | type) == "number" then ([., $line.seq] | max) else error("invalid sequence") end)' journal/observations-*.jsonl
     ```

   - If the snapshot is missing, behind or either check fails, keep the older core
     stopped. Resolve any disk or read errors, start the newer core on the working
     copy, check for healthy recovery and stop it cleanly. Verify coverage again
     before proceeding.
   - Back up `journal/` and `discoveries.json` outside `<scanner.storage.dir>`.

   Leave the later parts in place. The older core never prunes or reads them, but they hold the merge alias listings this version's startup folder check reads again after an upgrade. They cost their disk space until this version's journal cap or `maxAgeDays` prunes them.

3. **Saved frequency `centre` ("Tune as centre", since 2026-11-24).** A single `centre` member, even `false`, makes older cores refuse all saved frequencies, preferences and command usage with `OPERATOR_DATA_UNAVAILABLE`. On the stopped rollback copy, remove just this preference. Each saved frequency then tunes the usual way.

   Run the following commands from this version's source tree with Node 24.2
   or newer, as the core user or root. Substitute absolute paths to the
   **rollback copy** and a private, existing backup folder outside both
   installations. Run each command only for a file that exists and a version
   that needs it.

   The helper makes an exclusive byte-for-byte backup, writes and flushes a
   temporary file beside the working file, then renames it into place with
   the same owner and mode. If interrupted before the rename, the working file
   stays intact. If a command fails, stop and inspect the files. A failed
   backup write can leave a partial backup. Use a fresh backup name for a retry.

   ```sh
   node scripts/rollback-fields.mjs centre "<stateDir>/operator-data/state.json" "<backup>/operator-data-state.json"
   ```

4. **Clear call Keeps (`callClear`, since 2026-11-25).** A single entry with this field makes older cores refuse all Keep, unkeep and delete requests with `RECORDING_KEEPS_UNAVAILABLE`. They protect every recording from pruning. On the stopped rollback copy, run the helper as in step 3.

   ```sh
   node scripts/rollback-fields.mjs callClear "<stateDir>/recording-keeps.json" "<backup>/recording-keeps.json"
   ```

   All Keeps still protect their files. A clear call whose Activity row was pruned may stay hidden without its marker. To return to the newer version with both preferences and clear-call markers intact, switch back to the untouched current state with both cores stopped. Save any changes on the older installation separately first.

### Ignore skips sweeps

Marking a discovery Ignore (`PATCH /api/scanner/discoveries/:id` with `lockout: true`) stops its probes, blocks listen and takes its frequency out of sweeps on the sources it was heard on. Each lockout becomes a runtime exclusion of width max(the discovery's bandwidth, the narrowest raster step of the ranges holding it, 1 kHz) centred on it and clipped to the job's enabled ranges. The sweep's hops no longer list that channel; a hop whose channels are all locked out is dropped.

In-window jobs are unchanged. Rules: at most 256 lockout exclusions apply per job (lowest frequency first, the rest are listed unapplied); lockouts never empty a plan (if they would, none applies and all are listed unapplied); they are never written into the job's spec; while a lockout stays set, a PATCH or a restart plans with it again. Clearing or deleting the lockout restores the coverage. A locked-out discovery is never evicted at `maxDiscoveries` or pruned by `discoveryMaxAgeDays` (sweeps no longer hear it, so its last-seen time stops moving); delete it to drop it.

Setting, clearing or deleting a lockout replans the affected sweep jobs at once. The plan preview and the job show them as `lockoutExclusions` with `applied`.

### Hit statistics

Sweep job progress exposes per-hop visit, time and hold totals, and splits each hop's time into measured settle, discarded stale IQ, dwell, qualification wait, hold and overhead, which add up to it (see [API](../API.md)). These show what a pass really spent: a pass planned at 35 ms of settle and 185 ms of dwell per hop can take over a second per hop on a slow tuner. The planned figures stay in the job's `spec`; a sweep's `coverage` counts hops visited, not time.

Each job counts its hits: one per observation attributed to a discovery, per discovery with first and last hit time and whether the job first saw it. `GET /api/scanner/jobs/:id/hits` lists them (most recent first); the job's `progress.hitStats`, `scanner:progress` (`hits`, `newDiscoveries`) and `scanner:discovery` (`jobHits`) carry them too. In memory only: reset when a job starts (not on resume), dropped with the job, empty after a restart. Bounds: 2,000 discoveries tracked per job (later ones count in the totals only) and a 4,096-observation dedupe memory; past either bound the stats say `truncated: true` and are best-effort.

## Listening

`POST /api/scanner/discoveries/:id/listen` retunes live audio's `offsetHz` to the discovery when it is in the current window (409 `OUT_OF_WINDOW` otherwise). Probe audio is on the digital voice server at `/decoders/<probeId>/stream`.

### Identify a signal

**Identify** (`POST /api/scanner/identify`, spec § 10.8) checks the target with eligible decoders in the current window. It never retunes (409 `OUT_OF_WINDOW` outside it; 409 `SCANNER_SOURCE_BUSY` while a sweep holds the tuner). A click on the DC spike, a spur or comb tooth, or an IQ image is answered at once with `artefact` and no trial; broadband RFI is the answer only when nothing transmits within `timeoutMs` (15 s). Identify's live probe runs use one offset probe at a time with 300 ms pre-roll, each for its hold, and preempt passive and job probes; the channel path that would run them in parallel is not wired into identify yet.

A run with no free slot or CPU room (identify shares `cpuBudgetCores` with engines, probes and recordings, and never stops a recording, a job probe's recorded call included) waits up to 3 s (up to 8 s while a probe on its transport is still stopping), then ends `skipped-budget`; the trial's `reason` and the core log line `Identify run skipped: no probe slot` name why: `slot-busy`, `cpu-budget` or `slot-still-freeing`, and a `cpu-budget` trial's `budget` says what holds the cores.

A decode awaiting its pair keeps its run 3 080 ms (the 2 s separation that "Decodes reach the discovery" above requires, plus three DMR superframes), once per run, so one continuous transmission confirms within one request; a run with no decode keeps its hold. The result (`identified`, `candidate` or `unidentified`) always carries the measurements and the per-protocol trial list, and the observation lands in the discovery store like any other.

Each final target also carries a closed `verdict` ([API.md](../API.md#post-apiscanneridentify)); `nothing` needs proof that IQ kept arriving (a gap is forgiven after 2 s of blocks with no other gap), a level below the block threshold over the inner part of the tolerance (the tolerance less one spectrum bin) and no live track within 12.5 kHz, otherwise it is `could-not-test` (`no-samples` or `signal-nearby`). A request asking the same thing (same frequency, same tolerance) as a running job returns that job (200, not 201), as long as the job can still listen for at least 90 % of what the request asks.

A source takes at most 8 alive identify jobs; the next new one answers 409 `SCANNER_IDENTIFY_BUSY`. A `decoded` whose match came before the job carries `confirmedAcrossJobs: true`, and that match counts only if it is 2 s to 5 min old: an identity accepted earlier than that stays accepted in the store, but this job then needs its own two decodes. The two tune 409s carry `details.next`, the tune that clears them. If the window moves off the target, the result carries `ended: "window-moved"` and open trials are `cancelled`.

Identify jobs cannot be paused or edited and are not kept across restarts; pausing the receiver feed ends one (starting or running) as `cancelled` with reason `source-paused` and the results so far.

#### Identify for analog voice

Identify can run a private `analog-demod` trial on live IQ (`ambient`) or [replay captured IQ](#channel-gated-discovery-and-replay) (`replay`). Neither requires you to listen.

Separately, the `analog-fm` and `analog-am` trials read the live demodulator's squelch-delimited transmissions (decoder `live-audio`, the latest 32 kept) on the job's source within the target's tolerance, back to 30 s before the job started. A CTCSS or DCS tone on a `commanded` or `relay` frequency makes the target `identified` (`classified`), anything else that matches `candidate`; the tone is only ever the one the transmission tracker reported.

Identify never starts or retunes live audio. At the deadline, a `live-audio` trial with no match reports `no-sync` if live audio covered the target. If it never did, the standard core reports `not-needed` because it provides a private live trial (`runLive`). Only a runner without `runLive` gives `unsupported` with reason `no-live-audio` in that case. A digital decode keeps priority. Probe decoders whose program cannot run are listed in `result.decodersUnavailable` and are not respawned for 300 s. Details in [API.md](../API.md#post-apiscanneridentify).

#### Heard versus decoded

A live-audio trial ends `decoded` only when the matching transmission carried a CTCSS tone or a DCS code; a squelch opening without either ends `heard` (it was heard, nothing was decoded). The verdict rule is unchanged: `identified` still needs a tone or code on a `commanded` or `relay` frequency. Unless `exhaustive` is set, a `live-audio` match ends the other waiting `live-audio` trials. Digital probes and other ambient trials continue, so Identify can still wait for digital results. A successful analog replay stops the remaining replay trials for that capture.

#### Narrow digital trials

When the target lies in a band-plan range with a channel raster of 6.25 kHz or less (PMR446, land mobile), identify also tries `nxdn48`, `dpmr` and `dstar` even when the track's width suggests 12.5 kHz, scored at least 0.3 before the band priors (a prior of 0 still removes them). For an analog-looking track at 446 MHz the last narrow run ends about 10.6 s in, within the default 15 s.

#### Known protocol first

A discovery that decoded keeps its protocol as the known protocol: identify (and replay, below) try that decoder first, then every other plausible trial in the usual order, so nothing is skipped when the known one fails. The memory decays safely: a known trial that ran its full hold on a transmission and decoded nothing counts a miss, any accepted decode resets the count, and after 2 consecutive misses the discovery is planned like an undecoded signal until it decodes again. Misses are kept in memory only and never change the stored protocol or confidence. Scan job probes count misses the same way, except sweep probes (a hop cut cannot be told from an expired hold) and a protocol only a probe's last mode covers (`nxdn96`), which only identify can decay.

## IQ capture on detection

On by default in protected access mode (`scanner.iqCapture.enabled: true`; in legacy mode it is not started and one info line says so). It exists so a transmission can be identified after it ended, when no decoder was running in time. The flow is fixed: **capture → queue → replay trials → result → discard**.

1. **Capture.** A native tool (`wavekit-iqcap`, shipped next to `wavekit-chan`) keeps a 2 s full-rate ring of the source's IQ from the spectrum engine's tap. When a track surfaces and its discovery has no confirmed result for this transmission (not decoded yet, or a known protocol not yet confirmed live on it), and it is not a spur or an image, the scanner asks for a capture: the channel shifted and decimated to 48 kHz complex float32 (96 kHz for an ISM band or an OOK burst, or 192 kHz for a LoRa candidate, see below), from the pre-roll (500 ms by default) to the track's close or 4 s (for a track classed `analog-fm`, 2 s after the track started: see Early analog classification).

   At most 6 per source per minute and 2 at once; at most 256 MiB on disk. A track that passed the gate but has no discovery yet is captured too, so its first transmission is not lost: such captures take at most 2 of the 6 per minute. A pending capture whose signal becomes a discovery afterwards gives its share back at once, so a carrier admitted a few seconds after its gate pass does not block the next minute's short bursts. A short burst (a data packet, a push-to-talk over) that only becomes a discovery when it ends is captured at that moment: the ring still holds a burst that ended within its 2 s.
2. **Queue.** A finished capture joins one first-in, first-out replay queue. An identify job near it takes it over instead (at most 2, newest first) and replays it after its live runs.
3. **Replay trials.** Up to 8 trials: the known protocol first, then the probe modes the captured track scores (narrow digital included). They run one at a time through the `replay` probe transport (dsd-fme, multimon-ng, direwolf, rtl_433, acarsdec, dumpvdl2 and Meshtastic LoRa), faster than real time, at 0.15 cores of the probe budget, below identify and above passive. They do not need a live spectrum engine, so the queue drains even after the passive guard closed the engine.
4. **Result.** The first accepted decode is the result and ends the remaining trials; otherwise "no decode". A replay decode is accepted by the same rule as a live probe, except ACARS and VDL2: one CRC-clean acarsdec block or dumpvdl2 frame is enough on a replay, where a live decode needs two (see below). The result lands on the capture's observation like a live decode and feeds the known-protocol memory. An ACARS or VDL2 result whose observation has no discovery of its own lands at its channel the way a live ACARS or VDL2 decode does: it proves the one stored discovery within 4 kHz of the channel, else the channel's decoded record (opened if needed), and never opens a second record beside it.

   A live observation whose decode the channel's record took stays with that record: its later updates and its close open no second record at the channel. The same holds for a live ACARS or VDL2 decode placed on an observation without a discovery. The proof then says `replay`; it needs the capture's tuning to be `commanded` or `relay`.

5. **Discard.** The capture is deleted as soon as its result exists, or unreplayed when a live decode came first. One that never got a result is deleted 10 min after it finished. A capture across an epoch change, with a bad file or a failed process is never replayed. Nothing survives a restart; the startup sweep removes only files that are provably captures.

**Short APRS bursts.** The scanner waits for Direwolf's KISS connection before feeding it a replay or the start of a live signal. Live samples wait in the existing bounded pre-roll and input queue. If the queue fills, later samples can be lost. If the port stays closed through the APRS turn, the scanner discards the queued samples and gives the next scheduled live decoder its turn. The APRS trial is `cancelled` and counts as neither a tried protocol nor a miss. A later turn can try APRS again under the usual limits. For every live mode, the timer runs on schedule, but a failed trial or a known-protocol miss requires at least one nonempty chunk of IQ delivered to the decoder. Pre-roll counts. A replay runs one decoder per request, so an unopened port cancels that request without a verdict.

**Pagers come first in paging ranges.** In the EU the band plans include the French paging band (466.025 to 466.230 MHz on 12.5 kHz channels, plus the single pager channel at 446.5325 MHz), and the scanner also treats the wider 466 MHz paging range (465.975 to 466.550 MHz) as pager territory. A signal there that looks like 2-level FSK, narrow 4-level FSK or narrow FM is tried with the POCSAG/FLEX decoder before DMR and before the analog trial, so an analog "heard" never skips the pager decoder, even when the analog trial worked on that signal before. A 2-tone FSK signal with about 9 kHz between its tones (POCSAG and FLEX at 1200 or 2400 baud) is treated as a pager signal, never as digital voice.

**Data bursts try their data decoders first.** A bursty data emission is a signal with two FSK tones (two near-equal humps at least 6 kHz apart with a dip between them: POCSAG, FLEX, an FSK sensor), an OOK burst, or, in a band plan range that lists ISM, a burst of at most 1 s or one keyed on at most 75 % of the time (TDMA digital voice excepted). Its replay plan runs rtl_433 first when the band lists ISM, then POCSAG/FLEX when it has two tones, then the other probes, and the analog trial last. Sustained FM voice keeps the analog trial first. A two-tone signal gets the class `fsk2-wide`, not `analog-fm`.

**One emission, one track.** When the dip between the two tones of an FSK signal reaches the noise floor (a POCSAG pager at about 10 dB, an ISM sensor with ±30 kHz deviation), the tones show as two pieces. Pieces that key up on the same 50 ms block (or one block apart), are within 6 dB of each other, about as wide as each other (at most twice), and closer than one channel (0.8 of the channel raster, 10 kHz on a 12.5 kHz raster) or, in an ISM range without a raster, 150 kHz, are joined into one track for as long as it lasts. The pieces of a 125 kHz LoRa chirp join the same way. Two independent signals only join when they key up within 100 ms of each other with matching level and width; nothing joins on the first block after a retune.

**The scanner remembers what worked.** Every replay trial's outcome is kept per discovery (which decoder, how it ended, when, how often it ran) and survives a restart (`trial-memory.json` in the scanner storage directory; a damaged file is ignored and the memory starts empty). The next capture of that signal is tried in this order: decoders that decoded it before, the known protocol, decoders that ran without failing, untried decoders, then decoders that failed. A decoder that failed k times in a row waits 1, 2, 4 … minutes (at most 1 hour) before it is tried again, unless nothing else is left. At most 16 decoders per discovery and 2 048 discoveries are remembered; the oldest go first. The memory is not shown in the API yet.

### More decoders, when they can replay

The replay plan also names rtl_433 for ISM signals (a band plan that lists ISM at the capture, an OOK burst, or a known ISM discovery, whose trial then runs first), acarsdec for ACARS (a known ACARS discovery's trial runs first), dumpvdl2 for VDL2, AIS-catcher for AIS, the LoRa decoder for LoRa and readsb at 1090 MHz. rtl_433 reads the capture as it is, with every built-in protocol, and a sensor that repeats its frame in one burst is identified from that one capture (two matching checksummed decodes). 48 kHz is not enough for every OOK sensor: rtl_433 decodes 500 µs pulses at 48 kHz, but merges pulses of about 220 µs and decodes nothing (a recorded weather sensor with 229 µs pulses and a synthetic 220/408 µs frame both decode at 96 and 192 kHz and not at 48 kHz).

So a capture where the band plan lists ISM, or of an OOK burst, is made at 96 kHz with the same 47.4 kHz passband; audio decoders and the analog trial get it brought down to 48 kHz. FSK sensors whose deviation reaches past ±23.7 kHz do not fit a 48/96 kHz capture’s passband and need a wider capture or live input. The native replay tool can resample VDL2 to exactly 105 kHz (oversample 1), retaining its 25 kHz channel; dumpvdl2 then consumes U8 IQ.

Detection and identify captures whose candidate frequency lies in the EU LoRa sub-bands defined in `src/core/iq-capture/rates.ts` (867–868.6 MHz and 869.4–869.65 MHz, both endpoints included) request 192 kHz unless the LoRa prior is explicitly 0. Missing or non-finite candidate frequencies do not raise the rate. Other captures request 192 kHz when their band plan lists LoRa with a prior of at least 1. LoRa captures use 192 kHz with a 150 kHz passband (125 kHz plus a 12.5 kHz guard on each side; scaled from the default passband and capped to keep the capture filter cheap), and replay a 125 kHz channel at 250 kHz (two samples per chip) into the U8 Python wrapper.

The replay trial uses LongModerate (SF11, coding rate 4/8). The 250 kHz-bandwidth presets ShortFast, ShortSlow, MediumFast, MediumSlow and LongFast cannot be replayed: the maximum capture rate is 192 kHz, which cannot retain a 250 kHz channel. Resampling to 250 kHz does not restore the missing bandwidth. Older capture tools must explicitly acknowledge the wider passband before 192 kHz captures are requested; otherwise capture falls back to 48 kHz, which cannot replay LoRa.

The planner reports `lora-needs-192khz` in its skipped trials for any capture whose rate is not exactly 192 kHz (including legacy captures without a rate), so these trials consume no queue slot. Automatic VDL2 and LoRa replay trials run through the probe pool, using the same CRC-clean confirmation rules as their live decoders. AIS-catcher and readsb also remain live-only. acarsdec does replay: the capture filtered to the ACARS channel (9.2 kHz, see below), AM-demodulated at 48 kHz and resampled to 12 kHz audio.

A signal's measured centre can sit a little off its assigned channel. ACARS and VDL2 channels all lie on the 25 kHz raster, so a detection or identify capture of a signal less than 4 kHz from a raster channel between 117.975 and 137 MHz is made centred on that channel, and decoded and named there (an 8.33 kHz voice channel, 8.3 kHz off the raster, keeps its own centre). That filter is the replay tool's own (`--bandwidth 9200 --transition 1000`), and acarsdec adds none on replay: it is flat over an ACARS block (±3.6 kHz) plus 1 kHz of carrier tolerance (aircraft transmitter 5 ppm, receiver 1 ppm and Doppler at 137 MHz), about 3 dB down at 5 kHz, 6 dB at 5.1 kHz, and at least 65 dB down from 5.6 kHz, so an 8.33 kHz voice neighbour (85 dB down) and every 25 kHz neighbour are stopped.

A carrier about 5 kHz off the channel is only about 3 dB down and is not removed. Live acarsdec keeps its 25 kHz channel unless its experimental `channelFilter` option is on (see the decoder guide). dumpvdl2 gets the capture centre as `--centerfreq` and the channel as the frequency it decodes, at most 4.1 kHz apart: 12.5 kHz of passband minus the 8.4 kHz half-width of a VDL2 burst. A replay pairs identities only within itself, and a capture holds at most 4 s.

So ONE ACARS block with acarsdec `error` 0 (valid framing, parity and CRC-16, no bit corrected) is the decode of that replay, named by its registration. So is ONE VDL2 frame that dumpvdl2 printed: it prints a frame only after the burst header CRC, the Reed-Solomon FEC and the frame's CRC-16 have passed. The frame is named by its source address, which must not be 000000 or FFFFFF, and an embedded ACARS block that failed its CRC disqualifies it. Live and configured acarsdec and dumpvdl2 decodes keep the two-decode rule.

### Decode a stored snapshot offline

`scripts/decode-snapshot.ts` runs this same chain on a CU8 snapshot (`POST /api/sources/:sourceId/iq-snapshot`, at most 10 s): `wavekit-iqcap run` cuts a 48 kHz capture per channel and 4 s window, `wavekit-iqcap replay` filters it, and acarsdec or dumpvdl2 runs with the replay configuration. It prints every decoder line with the scanner's verdict (CRC-clean or not, identity) and a result per channel. Channels must be 25 kHz ACARS or VDL2 channels within rate / 2 − 23.7 kHz of the snapshot centre (±488.3 kHz at 1.024 Msps).

Build it with `node scripts/build-file.mjs scripts/decode-snapshot.ts`, then run `node dist/decode-snapshot.js --file /abs/iq0.cu8 --rate 1024000 --centre 133600000 --channel 133550000 --decoder acarsdec` where `wavekit-iqcap` and the decoder are on `PATH` (the core image). `--plan-only` prints the windows, offsets and tool arguments without running anything. Results print only once each decoder's output is complete. It exits 1 when a step fails (a tool or the decoder exits nonzero or is killed by a signal, or a pipe to one of them fails before the step finished), 2 on bad arguments and 3 when a program is missing. A pipe reset (EPIPE or ECONNRESET) after a step finished is normal: a tool that exits after its last command leaves that line unread.

**The first transmission is captured too.** A signal that passed the channel gate gets a capture even before it has become a discovery, at most 2 per source per minute (leaving at least 4 of the 6 for discoveries). When its replay decodes, the signal becomes a discovery with that decode. A replay that ends after the signal has left the scanner's short recent list (about 10 s) still lands when exactly one stored discovery of that source sits within 6.25 kHz (half a 12.5 kHz channel) of the captured frequency and can take that decode; with none, two or more, or one already decoded as another protocol, it is dropped.

**A live decoder does not skip the capture yet.** Every signal that passed the channel gate is captured within the limits above, even on a channel a paging or digital-voice decoder already listens to: the scanner cannot yet tell exactly when a signal started relative to when that decoder started (it would need the time each sample arrived), so it never assumes the decoder heard the start.

**Capture size.** A capture is complex float32: 8 bytes per sample, so a full 4 s capture is 48 000 × 4 × 8 = 1 536 000 bytes (about 1.5 MB) at 48 kHz and 3 072 000 bytes at 96 kHz or 6 144 000 bytes at 192 kHz. The 256 MiB cap holds about 174 full 48 kHz captures, 87 at 96 kHz or 43 at 192 kHz; a capture that would pass it is refused. At 6 captures per source per minute that is at most about 9.2 MB per source per minute at 48 kHz and 18.4 MB if every one is at 96 kHz, or 36.9 MB at 192 kHz.

### Decoder placement on busy channels

**Decodes from busy-channel decoders land on their channel.** A paging or digital-voice decoder that the planner moved to a band-plan channel reports its decodes at that channel, so they land on that channel's discovery (not at the tuned centre). Each such channel confirms its own identities: a colour code or capcode heard on one channel never confirms a decode on another.

dsd-fme excludes a channel while the ranker has a decode of a non-digital-voice
protocol within its existing 15-minute decode-hot window (strictly younger than
900,000 ms). DMR, P25, NXDN, YSF, dPMR and D-Star remain voice candidates;
paging, APRS, ACARS and other protocols do not. This evidence travels through the
activity snapshot, including decode history pulled by the ranker. Association
requires `|candidate centre − decoded channel centre| ≤ channelWidthHz / 4`:
3,125 Hz for a 12,500 Hz channel, including that boundary and narrower than half
a channel. Ambiguous associations exclude neither candidate. A recent checked
voice decode on that same centre wins over non-voice evidence for the same
900,000 ms window, regardless of which decode came later. Recent verified sync
on the exact running placement also overrides exclusion while its protection lasts.
Thus a pager at H + 6,250 Hz cannot suppress DMR at H.

A running dsd-fme activity slot without clean checked sync after its full dwell is
demoted for `max(60,000, dwellMs × max(1, maxMovesPerMinute))` milliseconds:
with the defaults, `max(60,000, 20,000 × 6) = 120,000 ms`. This allows six other
full dwells before retrying a failed channel. A zero move budget still holds
for a full 60,000 ms window (or one dwell, if longer). The cooldown applies strictly
before its deadline; at or after it a fresh run on the channel may compete again.
An incumbent without recent clean sync stays demoted until clean sync or a move,
even after cooldown expiry; continuous energy cannot revive that failed run when
a challenger arrives late. Demoted channels cannot challenge or fill free slots;
replacing a demoted incumbent still spends the shared per-source move budget.
There are at most 256 demotions (one quarter of the 1,024-candidate query cap),
oldest insertion dropped first.

Only explicitly `verified: true`, `crcErr: false` lines with absent or zero
`fecErrs` clear demotion and renew protection for the exact running placement.
Protection lasts strictly until `lastCleanSyncMonoMs + cooldownMs` (120 seconds
with defaults), and expires at that deadline even without new spectrum events.
Repeated clean evidence renews it; a restart resets it. Weak sync/CC hints and
CRC/FEC failures never renew protection: their only protection is the run's
initial `dwellMs` (20 seconds by default), expiring at or after the dwell boundary.

**Busy channels get the decoders.** Paging (POCSAG/FLEX) and digital-voice (DMR and similar) decoders can only run on a few channels of a band at once. The scanner ranks every channel those decoders could use by recent activity, and the decoder planner puts its spare channel slots on the busiest ones instead of only the ones nearest the tuned centre:

- a channel with signal energy in the latest spectrum block (no older than 1 s) always ranks first; an overloaded block shows no energy, and 10 s of overloaded blocks count as no fresh spectrum;
- energy in the last 2 minutes, or an accepted decode (timed by when it was decoded, not by later activity) or successful replay in the last 15 minutes, makes it hot; energy or a gated signal in the last 15 minutes, or a decode in the last 6 hours, makes it warm; nothing newer makes it cold again, so no channel stays busy forever;
- long-term occupancy only nudges the order, it never makes a channel busy on its own;
- a replay that ran on the whole capture and decoded nothing pushes the channel down for a minute; a replay that was cut short, cancelled or skipped for CPU counts for nothing;
- a signal is credited to the nearest channel within half a channel width; a signal halfway between two channels is credited to neither.

When the spectrum has no fresh block for 10 s, while the receiver retunes, or when it stops, the ranking is not used and the planner falls back to the nearest-first order. Updates reach the planner at most 250 ms late. The ranking costs about 2 µs of main-thread time per spectrum block on the reference Mac.
### Capture cost

Cost on the reference Mac: about 0.06 to 0.14 cores for the tool with 2 captures active (0.0002 with the ring only), about 11.4 MB of memory per source outside the file cap, and no measurable event-loop cost for the tap feed. Details and bounds in [API.md](../API.md#iq-capture-on-detection).

## Honesty and limits

- The initial detection measurement used one strong DMR capture. See the [quality benchmark](#quality-benchmark) for wider tests. False-alarm control adapts per range (CFAR), but a fresh dongle needs minutes to learn its spurs.
- A sweep can miss short transmissions: the preview reports probability of intercept per hop for `txDurationHintMs`, with each hop's own dwell. A broad sweep is mostly settle time: 172 hops with a 1 s timer settle take about 198 s, so a 30 s transmission on a quiet hop is caught about 15 % of the time and a 5 s one about 2.5 %; hops with recent activity get the revisit slots and much better odds.
- `scanner:progress` reaches WS clients at up to 2 Hz per job (one per 500 ms); every other scanner message keeps one per key per second, and all share the `ws.maxMessagesPerSecond` budget.
- That budget is shared with `scanner:activity`: when slots are scarce the limiter sends state messages first, then progress, then activity, so faster progress can delay activity updates (each still gets its latest state eventually).
- P25, NXDN, D-STAR, dPMR and DMR repeater rules are unvalidated until captures exist. Spectral guesses alone cannot prove the identity. See [digital voice identity checks](#digital-voice-identity-checks).
- Marker settle needs the RTL2832 test mode to reach the core; over some rtlmux/Wi-Fi paths it does not, and timer settle makes sweeps about 6× slower.
- By default one offset probe runs at a time. On a Pi 4 even that may exceed the CPU budget.

### How a signal's class is measured

The spectral class comes from the track's occupied bandwidth, spectral shape, envelope timing and how its power moves between bins. It orders the trials and decides what the recorder follows; it never names a protocol.

- **Width and shape.** A flat top up to 5.5 kHz reads `fsk4-6k25`, up to 10.5 kHz `fsk4-12k5`, up to 14 kHz `fsk2-wide`; a non-flat spectrum reads `gmsk-narrow` from 4 to 7.5 kHz and `analog-fm` from 7.5 to 18 kHz. A burst of 4 blocks or fewer reads `ook-burst` where the band plan allows ISM, a 30/60 ms envelope `tdma-ms`, and a steady line `carrier`.
- **Why width alone calls weak voice digital.** The -20 dB width of FM voice is how far its modulation reached so far, and it is measured on a spectrum averaged since the track opened. Weakness alone holds it down only close to the detection floor: with no line, synthetic speech passed 7.5 kHz within 1 s at 10 and 12 dB, while at 6 dB a track can stay under it for a whole 8 s visit. What leaves voice under 7.5 kHz, at the same widths as D-STAR, dPMR and NXDN, is a learned line through the signal, a young track or a narrow talker (a transmitter limited to about ±2.5 kHz).
- **Speech.** A track of at least 20 blocks (1 s at 50 ms blocks) whose power moves between bins like speech reads `analog-fm` at any shape from just over a carrier's width (4 FFT bins) up to 18 kHz, unless it is TDMA or two-tone data. The tracker measures each block's concentration (its strongest bin over the segment's power) and publishes its spread over the track (`blockSpreadDb`) and its mean change between consecutive blocks (`blockSwingDb`).

  Speech goes between a bare carrier and sidebands, so it needs a spread of at least 0.6 dB and a change of at least 0.2 dB. Synthetic digital modes measured at most 0.52 dB of spread and carriers at most 0.06 dB of change, from 8 to 30 dB. That margin holds only for signals that do not fade: under synthetic Rayleigh fading at low SNR, stationary digital reached 1.06 dB of spread and read `analog-fm` on up to 7 % of its snapshots, mostly at 10 dB.

  Such a false reading costs a bounded hold and possibly a recorder slot. The readings exist only when a block holds at least 35 FFT frames; without them the width class stands.

- **Regular keying.** Data keyed against a bare carrier moves its power between bins as far and as often as speech, so it passes both readings. It repeats and it jumps, and speech does at most one of those: a talker can hold a cadence, but rises and falls through intermediate values. The tracker scores the last 64 blocks (3.2 s) on how well the concentration matches itself at a period of 2 blocks up to a quarter of the window, and at twice that period, and on how much of its movement lies in steps of at least 70 % of its range within one block.

  A score of at least 0.85 and an edge share of at least 0.3 publish no reading, so the width class stands. Synthetic keying at 100/100, 200/200 and 75/75 ms against a carrier scored 0.89 or more with an edge share of 0.31 or more, and 125/125 ms from 0.33 at 20 dB and from 0.25 at lower SNRs, so at a low SNR it can read as speech on some snapshots. Synthetic speech of random syllables scored at most 0.84 on 32 blocks and 0.70 on every other window from 20 to 64 blocks.

  Evenly spaced syllables scored up to 0.99 with an edge share under 0.25, and only a limiter clipping all the time at 3 times its level reached 0.39, so such a voice narrower than 7.5 kHz can stay its width class.
- **Spur lines.** A learned baseband spur line switches its bins off in the detector, so a line inside a signal cuts it into pieces. Those bins still hold their measured power, but so does a real spur, so the power alone proves nothing. Two pieces on both sides of a line join when the hole between them is at most 18 kHz, every bin of it is above the threshold, and the segmenter's rules would keep them together. The tracker checks for a distinct peak beside a narrow carrier across a channel edge using the measured power in the masked bins.

  The same separation rule applies before and after the mask takes effect. Otherwise a piece more than 10 dB below the other within reach counts as a sideband, and peaks closer than the channel limit count as one emitter, such as two FSK tones. When two tones already share a track across the mask, the scanner keeps them together even if the dip deepens, provided the gap stays above threshold and the tones still match the FSK pairing criteria for spacing, level and width.

  With no channel to go by, a valley 6 dB below the lower peak, in the lower half of its height over the floor, keeps two emitters apart. A piece with nothing across the line takes the line only if the line's strongest bin stands at least 6 dB over what the line holds when idle (a learned spur holds its power with or without a signal). A line not seen idle since the last retune has only its level to go on: the piece takes it when it is at most 10 dB over the piece's peak.

  The joined track has the signal's whole width, shape and envelope; its centre comes from the pieces' own bins, so a spur between them does not pull it. The rules read one block, and a voice's peak wanders, so the decision stays with the tracks it made. Pieces no track holds yet decide at once, so a voice whose pieces come up together joins on its first block. A track holding a join gives it up after 4 consecutive blocks (200 ms) that refuse it; it then goes on as the piece on the span it held before the join, or at 4 blocks old if it joined younger, and as the stronger piece when neither lies more on that span.

  Its width, centre and readings start over. So a voice that a stronger neighbour comes up beside keeps its id and the neighbour opens its own, also when the block refuses the join outright: a stronger piece that only touches a track past a line it walked does not take it. Two tracks at least 4 blocks old, or that have parted, stay two until one closes. A segment entirely on a line is still dropped and its track flagged as a spur. On a line the concentration is read on the track's whole span, restarts when that span widens, and publishes only after 40 blocks on one span and from 0.65 dB of spread.

  Line-crossed synthetic digital reached 0.60 dB. Each widening restarts the count, so a track on a line usually gets its speech reading after several seconds, not after the 2 s those 40 blocks take.

What the spectrum cannot tell, and stays as it reads:

- A track under 20 blocks keeps its width class, so voice in the first second of a visit may read digital. Nothing in one early snapshot separates it from narrow digital.
- Under-modulated speech (RMS deviation of about 500 Hz) has the spread of a digital mode and stays its width class, as does a bare carrier between words. The recorder judges its own audio, so such a voice is still recorded.
- A digital mode that reads peaked and 7.5 kHz wide or more can read `analog-fm` by width; synthetic DMR, P25, NXDN96 and GMSK did at 16 to 20 dB.
- With a signal's carrier on a line, a bare carrier is dropped with the line, so a voice's pause longer than the track hang closes its track and the next phrase opens another.
- Keying that does not repeat (data bursts at irregular gaps, or a period over a quarter of the window, so over 250 ms at 1 s of track and over 800 ms from 3.2 s) has the readings of speech and reads `analog-fm` if its width allows. A keyed period also passes in the first readings of a track until the window holds two periods. With the idle carrier itself on a line, the bare phase is dropped with the line and only the data phases reach the tracker, which do not repeat cleanly: synthetic D-STAR there read as speech on some snapshots. The cost is the recorder's: `analog-fm` is the class a sweep hold follows and the wideband recorder treats as voice, and the recorder's own audio check then decides what it keeps. The class never sets a discovery's protocol.
- A bare carrier held on a line teaches the line that level, as a spur would. A piece on one side of it then stays out of the line, and pieces on both sides still join, so a repeater's speech after a long hold keeps its width. Off a line, the carrier is itself learned as a line in about 30 s. A shorter hold stays in the track's readings, which average over its whole life: a ±2.5 kHz talker after 20 s of carrier measured 0.47 dB of spread and 0.10 dB of change against 0.66 and 0.34 without the hold, and such a talker stays its width class. The recorder judges its own audio, so that voice is still recorded.
- A real spur beside a signal that was already on air when the line could last be seen idle, at most 10 dB over the signal, reads as part of it and widens it. Idle levels are forgotten on a retune, so on a fresh hop this is the normal case in a sweep. A spur between two pieces reads as part of the signal too: they join on the evidence of both sides, and its power counts in the track's width and shape.
- Two emitters across a line whose first block allows the join share one track until 4 blocks in a row refuse it, and for as long as no such run comes. A hop too short for that run shows them as one track. A voice whose pieces do refuse for 4 blocks in a row stays split until one of its tracks closes. When a voice's track closes in a gap between phrases, a carrier beside it across a line can take the join again until 4 blocks refuse it, so at 18 dB and up, in synthetic scenes, phrases with short gaps beside a carrier can read as one track and lose their own tracks.

  In synthetic scenes where the peaks initially merged on a fresh hop, with a voice and a carrier 8 kHz apart both on air on arrival, the first blocks read one `fsk2-wide` track 13 to 15 kHz wide, and the two parted within 0.65 s of arrival at 14 dB, 0.4 to 1.35 s at 24 dB and up to 2.75 s at 30 dB, so a hop of 3 to 7 blocks does not see the parting. Two voices 8 kHz apart both on air on arrival read much the same, and the second one's own track started at a median of about 3.4 s.

  The id that track opened with can go on as either of them. A DMR signal beside such a carrier at 24 dB read as one 13 kHz `carrier` for over 5 s, and in one of three seeds for the whole 8 s; at 14 dB the two opened apart at once. Two wide emitters whose skirts fill the hole, such as a voice with DMR or another voice 8 kHz up coming on air later, can stay one wide track for the visit. With no line the segmenter can also read such a pair as one, and a level test on a piece past the track's old span split a voice whose sidebands came after a bare lead.
- A map dense enough that only pieces of 2 bins or fewer remain between lines leaves nothing to join: every piece lies on a line and is dropped, so a weak signal there opens no lasting track.

### Quality benchmark

`scripts/bench/scanner-quality.ts` measures whether what shows on the waterfall is found and identified, and how fast. It plays a seeded synthetic scene through the real scanner on a virtual clock (the scanner's timers fire on scene time, so two runs of a scene give the same result): the spectrum detector, frame tracks, channel gate, passive-job discoveries with the built-in EU band plans, the IQ captures the scanner asks for, and the real replay trial plan for each capture.

A small scene (1.024 Msps, 12 s, one signal per class) runs in CI (`tests/unit/core/scanner/scanner-quality-bench.test.ts`). A full scene (2.4 Msps, 45 s, every class at 6, 10 and 20 dB) is for manual runs. The classes are NFM voice (sustained and push-to-talk), DMR-like TDMA 4FSK, POCSAG 2FSK, OOK and FSK ISM bursts (one OOK sensor near the band edge), AFSK1200, LoRa chirps, keyed CW, a birdie and a DC spike. SNR is carrier power over the noise in max(12.5 kHz, the signal's width).

Per signal it reports recall by class and SNR, time to first discovery, time to identification, records per signal (splits), false discoveries (DC, birdie, other), the stage where a signal was lost (track, gate, discovery, capture, trial plan, identify) and scanner CPU seconds per second of IQ. No decoder runs. A fake decoder answers when the plan holds the signal's protocol, the capture centre lies within 2.5 kHz of the signal (for rtl_433 and LoRa the capture must be at least as wide as the signal, and the signal must fit inside it), the capture holds the transmission, and the SNR reaches the decoder's floor.

Each trial counts a nominal 1 s. The fake capture port has the real one's limits: 2 captures at once, 6 per source per minute, and a 2 s ring, so a capture asked for late starts at most 1.75 s back. `--unbounded-captures` grants every request instead. A busy scene asks for far more captures than 6 a minute, so with the limits the full scene's identification is bound by the capture budget. `--file <cu8> --rate <Hz> --centre <Hz>` runs a capture instead and prints counts only, since it has no ground truth.

How to run it: [scripts/README.md](../../scripts/README.md#benchscanner-qualityts). A third scene in the CI test (2.4 Msps, 8 s) holds the FSK cases: a short ±30 kHz ISM FSK sensor, a 10 dB POCSAG burst whose tones fall apart, and an OOK sensor. A fourth (1.024 Msps, 8 s) holds a 10 dB and a 6 dB DMR carrier. A capture counts for a signal only if the signal was on air inside the capture's own IQ window (pre-roll to its end), not just during the track it was asked for.

Quiet-band scenes run in the CI test too: `lo-spur` (1.024 Msps, 40 s; the tuner alternates between one centre and one 200 kHz higher, 7 s per stay for three retunes, then stays, while a 20 dB receiver spur stays 150 kHz below the tuned centre, with a steady carrier and an NFM over at fixed frequencies: ground truth the spur's 2 records stay listed and unflagged, since two centres cannot tell it from two transmitters, and one record each for the two real signals; `--lo-lock off` disables the LO-locked spur rule for A/B runs), `sweep-spur-1024k` (a 3-hop tiling sweep at 1.024 Msps, hops 785 kHz apart, 6 s each, three rounds; receiver spurs at -500 kHz, -450 kHz and +250 kHz from the tuned centre and a real carrier in the first hop: a line at exactly -500 kHz lies past the detector's ±486.4 kHz span and is never tracked (a spur inside it, at -480 kHz for instance, is tracked and flagged like the others), every record of the other two is flagged and hidden, the +250 kHz one too although some of its on-bin readings are the ambiguous 3-bin flat line, the carrier stays listed), `sweep-spur-2400k` (the same at 2.4 Msps, hops 1.9 MHz apart, a spur at -700 kHz), `two-emitters-1024k` (two real carriers 300 kHz below the first and the second of 3 hops: both listed, nothing flagged), `carriers` (steady unmodulated carriers at 20 to 40 dB and one NFM over: carriers must show as `carrier`, the over as `analog-fm`) and `voice-id` (one 28 s NFM over with CTCSS at 20 dB).

The report's `ttc` column is the time from a signal's onset until one of its records first showed its expected class (`analog-fm` for FM voice, `carrier` for a carrier); `--seeds N` runs N seeds and prints the onset-to-classified and onset-to-identified latency of every signal with the false discoveries per seed. A capture counts for a signal only when the signal was on air inside the capture's own IQ window, with no slack at its edges.

More scenes are for manual runs (`--scene`): `noise-1024k`, `noise-2400k` (120 s of noise only) and `spurs-1024k`, `spurs-2400k` (the same with a DC spike and three birdies), where every discovery is false and the report adds false discoveries per IQ hour, and `gfsk` (60 s of 40 ms narrowband GFSK bursts every 300 ms at 18 to 24 dB, each up to ±2 kHz off; ground truth one discovery). `--rule1 on|off` (the duty-aware TDMA median above, default on) and `--rule2 on|off` (the repeated-pass rule, default off) switch the two weak-signal rules for A/B runs, and the report lists every admission the repeated-pass rule made.

### Truth scorecard

`scripts/bench/scanner-quality.ts --truth <dir>` checks recorder honesty and identify verdicts against labelled transmissions, offline and deterministically. It runs the real scanner on the virtual clock as the quality benchmark does, with the analog recorder in the loop and the tuning proven (as the receiver's commanded tuning is live, so the recorder records as it does live), and scores the recordings it keeps:

- **False voice**: a kept analog recording whose label on its channel is not analog voice (DMR, POCSAG, a carrier, noise). `digitalKeptAsVoice` counts the DMR and POCSAG ones.
- **Missed voice**: an analog voice transmission that no single kept recording holds whole (start and end within 300 ms). A transmission split over two files counts as missed (`splitVoice`).
- **Identify**: per labelled signal, whether the discovery holding it names the label's protocol (right), another protocol (wrong) or none (unidentified).

A recording counts as kept when its file is finalized and still on disk after the run, once every late verdict had time to settle: a 3 s noise tail, then 30 s of virtual time with no IQ, and on until the replay queue drained and every recording settled (at most 120 s more; what is left then counts in `unsettled`, gated at 0). Identify runs as in production: the scanner's own replay queue takes its finished captures one at a time and runs the real replay plan, the analog trial first.

Only the decoders are doubles. They answer from the labels, 1 s of virtual time per trial. A capture holds a label when its IQ window covers at least 1 s of it (or all of it when shorter); a probe trial decodes when the label is its protocol (DMR, POCSAG). The analog trial reports voice for analog voice (with the label's CTCSS tone when it has one) and a bare carrier for a carrier. For DMR, POCSAG, noise or an unknown label it holds no measurement: the real trial measures audio and can be fooled, so the double never claims what only that measurement could (its voice verdict is ideal: a weak voice is always heard).

A recorded always-on decode (multimon-ng or dsd-fme placed on a channel) is injected at its recorded offset through the scanner's ambient evidence path, with the receiver guard dsd-fme evidence gets. Recorded identify decodes (probe and replay) are not injected: the revision under test identifies for itself.

The run prints the scorecard as one JSON line, then one line for a person to read (the last two lines of stdout), and exits 1 when a total misses the checked-in limits in `scripts/bench/scanner-quality/truth-thresholds.json`, 2 on bad arguments, labels or limits. Limits are per kind of case (`synthetic`, `capture`; a kind with no case in the run is not gated), each a `max` or a `min` on a total (`identifyRight` has a minimum, so an identify regression fails too; a run of some cases only, `--only`, checks the maximums alone).

They ratchet: each is what the newest accepted scanner achieves, with no slack, and every file or transmission it still gets wrong is a named `exceptions` entry with its reason (its kind, case, metric, label and count). An exception takes exactly its count out of the totals (`excepted`, shown in the summary line), only rows on its channel (`frequencyHz`) and holding its time (`atMs`) when it names them, as every synthetic one does; a capture exception names neither (that would publish a real frequency), only its kind and label.

One that no longer finds its rows fails the run, so an upstream fix removes it and the limits only tighten; one naming a scene that does not exist is refused. The capture limits are calibrated on one reference capture set, so another set brings its own file (`--thresholds`). `--truth synthetic` runs only the built-in scenes: 4 s POCSAG messages; the live pager shape, a paging channel whose bursts read analog FM (a transmitter's premodulation filter fills the valley between the tones), on a quiet band where a second capcode's pages land on a co-channel twin discovery and on a busy band where identify's replays come late; a DMR repeater (continuous 4FSK) with an always-on decoder, a DMR handheld conversation that only identify decodes, FM with noise keyed like speech next to a steady carrier, speech-like NFM with CTCSS on two channels, and a whole 28 s repeater ID. They run with a directory's captures too, unless `--synthetic off`.

**Labels.** Captures stay where they are, read only; their labels live in a directory of their own, one `<name>.truth.json` per capture. Times are ms from the capture's first sample. A path-only example:

```json
{
	"version": 1,
	"capture": "/path/to/captures/<name>.cu8",
	"centreHz": 455000000,
	"rateHz": 1024000,
	"startedAt": "2026-01-01T12:00:00.000Z",
	"durationMs": 10000,
	"complete": false,
	"intervals": [
		{
			"frequencyHz": 455106250,
			"startMs": 1200,
			"endMs": 5200,
			"label": "pocsag",
			"source": "decoded-offline",
			"confirmed": true
		}
	],
	"decodes": [
		{
			"atMs": 5600,
			"frequencyHz": 455106250,
			"protocol": "pocsag",
			"via": "ambient"
		}
	]
}
```

`label` is `analog-voice`, `dmr`, `pocsag`, `carrier`, `noise` or `unknown` (never scored); `source` is `decoded-offline`, `decoded-live`, `ear` or `repeater-list`. Only `confirmed` intervals are scored (`--unconfirmed` scores proposals too). An analog voice interval may name its CTCSS tone (`ctcssHz`). With `complete: true` every transmission is labelled, so a kept recording that matches no label is false voice. `via` is `ambient`, `probe` or `replay`; only `ambient` decodes are injected, from the capture's start to 2 s past its end. A directory's captures run in name order as one session: each starts at its real offset from the first on the virtual clock, with the scanner state the earlier ones left, as a restarted core continues its discovery store. `--separate` gives each capture a fresh state.

**Proposing labels.** `scripts/bench/scanner-truth-label.ts --captures <dir> --out <labels dir>` reads each `<name>.cu8` with its `.capture.json` (and its `.discoveries.json` and `.activity.json` when present). It finds the occupied channels (spectral peaks and the frequencies those files name, snapped to 3.125 kHz) and cuts each channel's on-air stretches. Each stretch is FM-demodulated and run through multimon-ng (POCSAG 512, 1 200 and 2 400) and dsd-fme (DMR: at least 3 frames with the same colour code and no CRC error).

A stretch a decoder decodes is labelled and confirmed. A stretch a recorded live decode falls in (from its start to 1 s after its end) is proposed with that protocol, unconfirmed: on a channel that carries analog and digital overs, a decode next to an analog over says nothing about it. Every other stretch is proposed as `carrier` (its audio holds no modulation) or `unknown`, unconfirmed: listen to its WAV in `<labels dir>/<name>.segments/`, then set the label, `ctcssHz` if you hear a tone, and `confirmed`.

The live decodes become the file's `decodes` (always-on decoders as `ambient`, identify probes as `probe`). Existing label files are kept unless `--force`. It writes only under `--out`; a malformed side file stops it with the file's path.

**Scoring a revision.** `make truth TRUTH=<labels dir|synthetic> TREE=<checkout>` scores any checkout (a `git worktree add` of a candidate image's commit; `TREE` defaults to this one; `TRUTH_ARGS` passes more flags) and fails when the scorecard does (make reports any failure as exit 2; the bundle it builds, `output/bench/truth-scorecard.mjs`, keeps the scorecard's 1 and 2). It runs `node scripts/bench/scanner-quality/build-against.mjs --tree <checkout> --out <file.mjs>`, which bundles this harness against that checkout's scanner (`src/`, the test doubles and the workspace packages resolve there), so the same truth set and limits score every revision. `TRUTH=synthetic` needs no private data.

A run of the synthetic scenes and 18 ten-second captures takes 2 to 4 minutes on a laptop, and two runs give the same scorecard: the virtual clock waits for every recording write in flight, and a step that waits too long counts in `ioOverruns`, gated at 0. Usage: [scripts/README.md](../../scripts/README.md#benchscanner-qualityts).

### Why a DMR band scan found only Heard signals

A sweep decides whether to probe a track at the end of its hop dwell, about 150 ms (3 blocks) after the settle, or at its gate's answer if a qualification lengthens the visit (at most 450 ms). A track that young carries no TDMA signature yet: the envelope autocorrelation needs at least 300 ms and the first track update that has it comes after 1 s. The spectral classifier labels a track of up to 4 blocks an OOK burst unless the band's ISM prior is below 1, and in a sweep the classifier saw no band prior when no job range at that frequency named protocols (a 135 to 174 MHz range is enclosed by no single built-in plan).

So every young land-mobile track became an ISM burst, which has no probe mode: no probe, no deferral, no decode, and the discovery stayed `activity` or `candidate`. Identify was not affected because it uses the band-plan priors. Fixed: a sweep over a range that names no protocols takes the band plan's ISM prior at that frequency, except inside the OOK short-range-device allocations (314 to 316, 433.05 to 434.79, 863 to 870 and 902 to 928 MHz), where a short burst stays an OOK burst.

A second cause: the dsd-fme `auto` (DMR) mode held for 600 ms, below a DMR late entry (about 1.8 s); its hold is now 1 800 ms (which also lengthens P25 and other `auto` probes). Ruled out: hop dwell and the probe budget. Still conditional: the CPU guard defers probes when the container runs above 90 % of its CPU quota, and such deferrals are recorded as `budget`.

### Known limitations

- Relay and live audio default to the first non-dedicated source. Explicit source selection routes that source's IQ, capabilities and controls together. If every source is dedicated, implicit selection is rejected; select a source explicitly. Legacy live-demod callers supplying a fixed fanout cannot switch radios at runtime without supplying the source router.
- A dedicated source added at runtime (`POST /api/sources`) is not excluded from the default-source choice until the core restarts. This matters only when no shared source existed at boot.
- An enabled relay without an explicit source cannot start when there are no configured shared sources (including an empty source list). The core exits during startup; configure a shared source, select a source explicitly, or disable the relay.
- After a fatal spectrum worker failure, passive discovery can remain failed until a source reconnect, capability change or settings update rebuilds it. `passive.enabled` describes the configured job's presence, not successful scanning. Inspect its job state and the spectrum engine error.
- Spectrum-only clients receive no automatic profile notification for that fatal failure. Consult `scanner:status` or `GET /api/spectrum` when frames stop; re-subscribe after cleanup to request a fresh engine. Automatic bounded passive recovery and direct display failure notification remain follow-up work.
- The CLI's `6 Scan` view ignores scanner fields it does not know yet (newer track fields, for example); the web app's Scanner drawer shows them.
- Per-range `sensitivity` changes only the detector's false-alarm target in that range; integration time stays job-wide. Ranges with identical edges share one target (the most sensitive one set; a range without one counts at the detector's current target). Where ranges overlap only partly, the detector uses the first matching range; overlaps are not split.
- Per-range `dwellMs` applies to whole hops: a hop that also covers a neighbouring range dwells as long as the longest of them.

### Rules as implemented (spec wording notes)

These are the rules the code follows where the design spec's wording differs:

- `decoded` is reached by the first accepted identity (the protocol's confirm rule), not by any identity-bearing evidence.
- The spectrum worker emits a block summary for every block except alarm (`untracked-retune`) blocks, so an alarm block produces no `spectrum:frame`.
- The spectrum worker runs its per-frame path in a wasm kernel (`dist/spectrum-frame.wasm`) when it loads, else in JS, with identical results; the worker's `spectrum frame path` log line says which. `WAVEKIT_SPECTRUM_FRAME_PATH=js` forces JS, `=wasm` warns when the kernel is unavailable; `WAVEKIT_SPECTRUM_FRAME_WASM` names another artefact. A kernel built from older sources than the bundle is refused (`artefact older than its sources`): rebuild it with `native/wavekit-frame/build.sh`. Details: [PERFORMANCE.md](../PERFORMANCE.md).
- The wideband analog recorder demodulates in a wasm kernel (`dist/wideband-nfm.wasm`) when it loads, else in JS, within ±1 LSB with the same voice gate, tone class and CTCSS verdicts; the `wideband NFM chain path` log line says which. `WAVEKIT_RECORDER_DSP=js` forces JS, `=wasm` warns when the kernel is unavailable; `WAVEKIT_RECORDER_DSP_WASM` names another artefact. A kernel built from older sources than the bundle is refused, as for the frame kernel. Details: [PERFORMANCE.md](../PERFORMANCE.md).
- Impulse blanking (spec § 4.9, R6): a frame is blanked when it is at least 6 dB over the previous block's integrated mean power per bin on at least 50 % of the usable bins; the first block of an epoch is judged against its own per-bin median ÷ ln 2. Periodic RFI is active after at least 3 impulse events (blanked frames within 2 N samples count as one) whose last two intervals agree within ± 10 %; the period is their mean. (The spec says "over the per-bin floor" and "3 blanked frames"; the floor reference would blank steady wideband occupants.)
- IQ image match (spec § 4.9, R7): the −6 dB OBWs agree within `max(30 % of A, 2 RBW)`. (The spec says "± 30 %"; the 2 RBW term is needed for 1-RBW tones.)

## Spectrum and waterfall

The `spectrum` WS channel carries `spectrum:frame` messages from the core spectrum service: `{sourceId, profile, epoch, tuningTrust, centerHz, sampleRateHz, binHz, nativeBinHz, startHz, binCount, bins, binEncoding: "u8-halfdb-127.5", floorDbfs, thresholdDb, tracks: [{startHz, endHz, flags: {burst, iqImage, edge}}], masks: {dcHz, dcGuardHz, spurRanges}, snapshot?, at}`, max-hold over the frame interval (restarted when the epoch changes, so a frame never mixes two centres during a sweep). Decoding `bins` (base64 → bytes, dBFS = v / 2 − 127.5):

```js
// frame = msg.data of a "spectrum:frame" message
const bytes = Uint8Array.from(atob(frame.bins), c => c.charCodeAt(0))
const dbfs = Array.from(bytes, v => v / 2 - 127.5)
const hzOf = i => frame.startHz + (i + 0.5) * frame.binHz
// draw dbfs[i] at hzOf(i); grey the axis when frame.tuningTrust === "unverified"
// never merge rows across a change of sourceId, epoch, profile, binHz or startHz
```

**Selection.** `{"type":"subscribe","channels":["spectrum"]}` without options gets the default profile (`scanner.ws.spectrumHz` 10 × `scanner.ws.spectrumBins` 512, both runtime-PATCHable) on every eligible source. `"options":{"spectrum":{"sourceId":"rtl","hz":25,"bins":2048}}` selects one source and one profile for that client: `hz` is snapped to 0.5 and clamped to 0.5–25, `bins` is rounded and clamped between 128 and the smaller of the host cap and summary budget (up to 8192). Omitted fields take the default values. Subscribing again switches without a gap; subscribing without options returns to the default selection; `unsubscribe` or a disconnect releases the demand. Rapid re-subscribes coalesce: only the latest is answered.

**`spectrum:profile`** is sent to that client only, as the ack to a subscribe or as a notice after a permanent source removal or a default-profile change that remapped it: `{selection: "none" | "default" | "source", sourceId, profile: {key, hz, bins} | null, effectiveHz, outcome: "default" | "exact" | "nearest" | "rejected" | "removed", adjusted: ("hz" | "bins" | "profile-limit" | "averaging" | "backfillMs")[], backfillFrames?, removedSourceId?, code?, message?}`. `selection: "none"` means no frames. A `rejected` request (`SPECTRUM_OPTIONS_INVALID`, `SPECTRUM_SOURCE_NOT_FOUND`, `SPECTRUM_SOURCE_NOT_IQ`, `SPECTRUM_SOURCE_REMOVED`, `SPECTRUM_ENGINE_ERROR`) keeps the previous selection.

**Limits.** The server serves the nearest admissible profile and never rejects a request for its size. Above `scanner.ws.spectrumMaxProfiles` (4 distinct non-default profiles over all sources; config-only, 1–16) a request maps to an active profile on that source (preferring one not larger than the request) or to the default, with `outcome: "nearest"` and `adjusted: ["profile-limit"]`. Averaged profiles count against the same limit; an averaged request maps to the nearest profile with the same averaging, else to averaging off (the default always qualifies), adding `"averaging"` to `adjusted` when the averaging changed. `GET /api/spectrum` reports `limits` (also `averaging` 1–32 and `backfill` bounds).

**Averaging and backfill (opt-in, per client).** `options.spectrum.averaging` (1–32, default 1 = off) gives an exponential average over n frames per bin in dBFS after each frame's max-hold (`avg += (frame − avg) / n`, seeded with the first frame, restarted on a new epoch, stream or bin layout). It is part of the profile: the key becomes `<hz>:<bins>:a<n>` and `profile.averaging` is set only when n > 1; clients that never send `averaging` never get an averaged profile. `options.spectrum.backfillMs` (0–10000, default 0 = none) replays recent frames of the current stream and epoch after the ack; the ack's `backfillFrames` says how many follow. Without either option a client gets plain max-hold frames and no backfill.

**Cadence and resolution.** One frame per `ceil(blockHz / hz)` block summaries, with `blockHz = 1000 / integrationMs` (20 at the default): 25 Hz gives 20 Hz, 10 or 15 Hz gives 10 Hz. `effectiveHz` is that cadence while blocks flow and an upper bound across sweep settles and gaps. `binCount ≤ bins` (never upsampled) and `binHz` is the true width; `nativeBinHz` is `fs / fftSize`, so `binHz / nativeBinHz` is the total max-hold factor. The engine's summary budget `scanner.ws.spectrumSummaryBins` (2048, config-only, 512–8192) caps the detail any profile can get; it is not a client setting.

Clients get at most min(host bins cap, summary budget) bins: `scanner.ws.spectrumBinsCap` (`auto`, the default when absent, measures the host once at startup; or a fixed 2048, 4096 or 8192) sets the cap and `limits.binsCap` reports it. The default profile keeps 128–2048; detail above 2048 bins also needs `detection.fftSize` ≥ 4096 at 2.048 Msps.

**Ordering and client rules.** A `spectrum` subscriber gets the current state on subscribe (ack, then one snapshot per source of the current epoch, then live frames). The snapshot is not a replay of missed messages. With `backfillMs` the ack is followed by up to 64 `backfill: true` frames (oldest first, at most 512 KiB of message JSON) before the snapshot; a backfill frame has no `snapshot`, its `at` is the arrival of its newest block, and the snapshot's block is not replayed.

Backfill covers only the current epoch, so it never spans a retune. A snapshot frame has `snapshot: true` and is the latest block of the current epoch at the client's profile (none while a retune settles). Reset the waterfall on every `spectrum:profile`, except that an `outcome: "removed"` notice with `selection: "default"` drops only `removedSourceId`'s waterfall. Compare epochs for equality only; they restart with the engine. Spectrum messages bypass the scanner limiter and do not count toward `ws.maxMessagesPerSecond`.

Engines run while a job or a `spectrum` client needs them, also with `scanner.enabled: false`. `tuningTrust` on frames: `unverified` frames have an untrusted frequency axis (grey it out). Status warnings (`GET /api/spectrum` `sources[].warnings`): `untracked-retune` (the scene moved without a command the core saw; the shift is reported when it can be estimated) and `host-centre-mismatch` (the receiver reports another centre than the core's caps). `GET /api/spectrum/occupancy` returns hourly duty per 12.5 kHz bucket for the last 7 days.

**Stable tracks.** A frame track the tracker associated with an open track also carries `trackId`, `snrDb` (lifetime mean), `peakDbfs` (lifetime max), `blocks`, `ageMs` (first seen ≈ `at` − `ageMs`), `surfaced` (recomputed every block, not sticky), `flags.spur` and, when the scanner has a discovery for it, `scanner: {discoveryId, protocol, confidence}`. Key tracks by `sourceId` and `trackId`; the id survives the tracker's 120 s rollover. A track grows by at most 260 bytes of JSON. See [API.md](../API.md#spectrumframe).

**Cursor tuning:** inside the window `PATCH /api/live-audio/config {"offsetHz": …}`; outside it `POST /api/tuner/:sourceId/frequency {"hz": …}`, which preempts a running sweep (`paused(preempted-operator)`).

## Burst IQ capture (fixtures)

The job option `capture: {enabled, mode: "wideband" | "channel", preMs: 1000, postMs: 500, onlyDecoded: true, maxPerHour: 6}` (defaults shown; `enabled` is required when present, the default mode is `wideband`, `preMs` 0–5000, `postMs` 0–10000, `maxPerHour` 1–60) records the IQ of a transmission with pre-roll from the engine's ring. By default only transmissions that decode are kept, at most `maxPerHour` per job. `PATCH /api/scanner/jobs/:id` can change `capture`.

- **Modes:** `wideband` keeps the whole source window at the source rate (a `channelizer-golden` fixture when it decoded with payload fields at ≥ 2.048 Msps); `channel` keeps a 48 kHz cu8 channel centred on the target (`tail-golden`).
- **Files** under `scanner.storage.dir/captures/`: `<id>.cu8` (IQ), `<id>.json` (exactly a fixtures manifest v2 entry: `role`, `decoder`, `decoder_options`, `sha256`, `sample_rate`, `center_hz`, `duration_s`, `expected` payloads from the decode) and `<id>.scanner.json` (the `ScannerCapture` record: job, observation, discovery, epoch, sample range, pre-roll clipping). `storage.maxCapturesMb` (256) caps the folder; the oldest captures go first.
- **REST:** `GET /api/scanner/captures` (newest first), `GET /api/scanner/captures/<id>.cu8` or `<id>.json`, `DELETE /api/scanner/captures/:id`.
- **Promote a capture to a fixture:** copy the `.cu8` into `fixtures/raw/`, append the `.json` entry to `fixtures/manifest.yaml` under `fixtures:`, and run the fixture checks. Never commit the IQ.
- **Privacy:** payloads in `expected` carry identifiers (talkgroups, radio ids, callsigns); entries are `license: "private"` with `fetch.kind: "private"`.

## Troubleshooting

- **`settleMode: "timer"`** in `GET /api/scanner` `engines[]`: test-mode markers do not reach the core (rtlmux or the network path drops them). Sweeps still work, about 6× slower; check `markerSupported` and the measured `settleMs`.
- **`stuckTestMode: true`**: the receiver stayed in RTL2832 test mode. Send any tuner command (for example the same frequency) and check the rtlmux version.
- **`floorOccupied: true`**: a wideband emitter fills the window, so the floor estimate is high and weak signals hide under it. Tune away or narrow the range.
- **`overload: true`**: the ADC clips. Lower the gain, or use `tuner.overload: "reduce-gain"` on sweeps.
- **The whole window jumps up on one band** (often 868 or 915 MHz with a high manual gain): the front end overloads before the ADC clips, so `overload` stays false. Hops without a job gain use the per-band gain table (`tuner.bandGain`, `PUT /api/tuner-band-gain`), which lowers the gain in the ISM bands by default and gives your exact gain back when the scanner returns the tuner; see [CORE-REFERENCE.md, Per-band gain](../CORE-REFERENCE.md#per-band-gain).
- **`overloadHint: { reason: "front end may be overloaded at this gain" }`** in `engines[]`: with a manual gain, at least 5 % of spectrum frames (and at least 50) were blanked as broadband impulses over the last ~30 s at this gain. Steady broadband blanking at a fixed manual gain usually means the front end is overloaded, not that the band is noisy. Lower the gain (or set a band gain) and compare; the hint clears once blanking falls back under the threshold. It never shows in AGC or when the gain is unknown.
- **Passive disabled on a slow host**: `engines[].passive.disabledReason` names the cost: `engine-cpu` (the whole engine, passive alone or saturated) or `passive-cpu` (what passive adds to a shared engine). When a waterfall or another job shares the engine, the guard judges only what passive adds over a baseline it measures with passive briefly off (`measuring baseline`: a one-minute pause, at most once per 30 min, not a fault); a shared engine at 95 % of a core or more turns passive off whatever the baseline. Raise `scanner.passive.maxEngineUtilization` in the config if the host can afford it; a shared engine retries passive every 15 min.
- **No probes start**: probes wait for the CPU budget (`cpuBudgetCores`), the CPU guard (`cpuGuardPercent`, see `cpuGuard.percent`) and `maxProbes.offset`; compare `budgets` in `GET /api/scanner` (`cpuCoresInUse` counts engines, probes, analog recordings and analog trials; each wideband recording holds about 0.06 to 0.07 cores, so at a 1-core budget six of them leave no room for a 0.5-core offset job probe). Identify runs above the measured CPU guard but shares the budget: identify probes, job probes, recordings and analog trials are all admitted against the same total (engines + probes + reservations + new <= `cpuBudgetCores`), so `cpuCoresInUse` never reads above the budget.

  Identify never stops a recording, neither a wideband recording nor a job probe following a recorded voice call, and preempts a job probe only when stopping the job probes it may stop makes room for its own probe, checked again before each further probe; when recordings, analog trials and held calls alone leave no room, job probes keep running and its trials end `skipped-budget` with reason `cpu-budget` and a `budget` split (engines, probes, recordings and analog trials).

  The cores a stopped job probe frees stay held for identify against new recordings and analog trials until its probe starts: one is refused only when it would leave identify no room once the probes it may stop are gone. Holds are pool-wide, at most 8 s from the first stop whatever identifies follow, then none for the next 8 s, so a recording waits on them at most 8 s in any 16 s (job probes ignore them; in those 8 s identify may still stop a job probe and a recording may take the freed cores).

  A recording that would not fit beside a running identify, or would take those held cores, waits for the next snapshot and starts late (its start may be `cut`). Discoveries that never got a probe report `undecodedReason: "budget"`. Passive jobs get no offset probes unless `passive.offsetProbes` is on.
- **No analog trials run** ("Analog trial refused" logs only once a minute per reason): `analogTrials` in `GET /api/scanner` counts every refusal since the start per reason (`refused`, for example `gate-pending` or `capture-busy`) and `gateNeverPassedTracks`, the gated tracks that closed without ever passing the channel gate; a gate loss such as an over inside a channel gap shows there directly. See [API.md](../API.md#get-apiscanner).
- **`disk: "disk-low"`**: free disk is below `storage.minFreeDiskMb`; recordings, evidence and captures stop until space returns.
- **503 `SCANNER_STATE_UNAVAILABLE`**: the scanner could not read its jobs or settings at boot. It runs without them (in-window jobs and the spectrum feed still work) and never overwrites the unread files; fix the files under `storage.dir` and restart.

## Channel-gated discovery and replay

A fitting one-hop sweep parks after settling: it stays tuned and keeps the epoch
and track ids. Sweeps are counted from received samples covering the dwell,
not elapsed wall time; `sweepPeriodMs` is null while parked. Resuming at the same
verified centre, rate and gain skips the tuner write. Multi-hop revisits that
choose the same centre likewise avoid an unnecessary retune.

The channel-matched gate integrates power and floor across the channel width
(from occupied bandwidth, raster, or the default), rather than judging one bin.
Its threshold `kCh` adapts to false alarms per range: runs ending without a pass
count toward adaptation. That adaptation persists across epochs, while slot runs
reset. Defaults require 300 ms at 6 dB channel SNR, or 100 ms at 9 dB for bursts.
A track inside a burst range that other ranges overlap (ISM 433 inside 70 cm and UHF
land mobile) may pass by either rule, so a 150 ms sensor burst passes while a long weak
carrier there still passes by the 300 ms one. A joined FSK track is also measured on its
strongest tone, so the empty gap between its tones does not count against it.
Where a range's channels are narrower than its raster (9 kHz channels on a 12.5 kHz
raster leave 3.5 kHz between them), the gate also measures each gap between two channels
with a channel of the same width centred on it. A signal whose band fits a raster channel
is judged there exactly as before; one that fits no raster channel but a gap channel (an
off-raster walkie, a carrier on a channel edge) is judged in that gap channel, on its own
reading, instead of being split across two channels and diluted. Gap channels learn their
own false-alarm threshold, never below the one of their range's raster channels. When a
plan has too many channels for the gate, gap channels are dropped first.
Only passed tracks create discoveries, with one exception: an accepted identity
decode places a short burst even before its gate passes (for example AIS, VDL2
or LoRa), retaining the original observation close.

Labels now come only from evidence. Spectral classes and band priors order trials;
they do not name protocols. Show `proof.summary`, with these forms:

- `DMR decoded (CC1, TG 9)`; decoded identities, talkgroup and encryption are
  included when present.
- `Analog FM voice, CTCSS 88.5` or `Analog FM voice, DCS 023N` (`I` for inverted);
  without voice, omit `voice`; AM uses `Analog AM`.
- `Analog FM voice` or `Analog AM voice` without a tone.
- `Digital, not decoded (tried DMR, dPMR, NXDN)`; unavailable programs are named,
  for example `Digital, not decoded (tried dPMR; dsd-fme unavailable)`.
  With none tried: `Digital, not decoded (no decoder available)`.
- `Carrier only`.

Proofs belong to individual transmissions. A discovery selects its strongest
proof, newest on ties: decoded, analog tone, analog voice, digital undecoded,
carrier only. Summaries are at most 160 characters, abbreviating long trial lists
with `+<n> more`. `evidence=proven` includes valid proofs except digital voice hints.
`weak` includes sync-only and verified TG/SRC with unknown CC, as well as activity without proof.
`all` is the default. Trial, analog and unavailable evidence is in memory only.
After restart, only persisted decode evidence rebuilds proofs; other discoveries
read `weak` until new evidence arrives.

A discovery without a proof reads `unknown` / `activity`, whatever an older
guess stored on the record said; the stored fields are kept. It may carry a
display-only `hint`: `lora` (a short 100 to 150 kHz burst inside an EU LoRa
slot), `ism-device` (a short or OOK burst up to 25 kHz wide in an ISM band; try
rtl_433), `analog-voice` (a longer signal within 3 kHz of the LPD433 25 kHz
raster, 433.075 to 434.775 MHz), otherwise its spectral class. A hint is never
a protocol label. Band-plan priors come from the narrowest covering range that
lists protocols. Inside the EU `ism-433` band the scanner also treats
433.075–434.775 MHz (LPD433, 25 kHz channels, analog FM and ISM) as a narrower
range for trial order and hints, so there analog FM is tried before DMR; it is
not a separate band-plan entry.

Capture starts at gate pass. Scans replay captured IQ before taking a live hold.
Every planned trial is recorded as `pending` first, so skipped or unavailable
work remains visible. A known protocol runs first; otherwise one analog trial
precedes digital probes. Qualified CTCSS or DCS produces `decoded`; voice without
a tone is `heard`. FM requires at least 8 dB discriminator quieting in at least
half the frames; AM requires at least 6 dB quieting. Data clustering is checked
before voice. Outcomes also include `data-like`, `carrier-only` and `no-sync`.
An analog decode or heard voice ends that capture's remaining digital replay;
data-like and carrier-only outcomes still allow digital trials. GMSK can currently
read carrier-only; real-corpus calibration remains open.

Replay and identify share one analog admission slot and the probe pool's core
budget, reserving 0.05 core per analog trial. Measured analyze cost was 14–22 ms
per capture, with 21–33 ms for the sliced tone pass and about 2 ms event-loop p99:
about 0.03 core total in that benchmark. This is not a live-host
capacity guarantee; a Rust tone pass remains a follow-up.

“Decode here” uses `waitUntilSignal: true` with optional `waitMs` (default five
minutes, at most ten). A gate-passed transmission already on air qualifies;
an older nearest track cannot hide a newer eligible one. The trial timeout starts
at the transmission start. No signal ends honestly with `ended: "no-signal"`.
Progress reports settling, holding, trialing, replaying, capturing or watching,
with the current hold/trial and replay queue depth; see [API details](../API.md#scanner-evidence-and-activity).
Capture is on by default, and runs only in protected
access mode (`scanner.iqCapture.allowLegacy` is reserved for legacy mode later).

## Identification from running decoders

Configured, running decoders identify scanner discoveries without starting a
probe: readsb (ADS-B), acarsdec (ACARS), dumpvdl2 (VDL2), AIS-catcher (AIS),
rtl_433 (ISM), direwolf and multimon-ng AFSK1200 (APRS), multimon-ng
(POCSAG/FLEX), dsd-fme (digital voice), and Meshtastic LoRa. Their output must
come from the discovery's source with commanded or relay tuning trust. When a
decoder has no configured source, its placement identifies the receiver that
heard the message. An explicit source still has to match the placement. ACARS,
VDL2 and LoRa output with a missing or zero frequency uses the actual channel
placement (tuner centre plus channelizer offset), or the single configured target
when unplaced. Multiple configured targets without a decoder frequency give no
placement; a configured target is never a band default. Ambient evidence from
every decoder also needs trusted tuning: it stops after an external SDR++ retune
until the tuning is trusted again.
Malformed or out-of-channel frequencies prove nothing.

An ambient identity needs two checksum-valid decodes at least two seconds apart
and no more than five minutes apart (ADS-B is the exception: two CRC-valid Mode S
frames confirm with no minimum spacing; aircraft records need advancing message
evidence 2 s to 5 min apart). When the DTO includes content, their logical
message identities must also differ. Reception level, noise, RSSI/SNR, errors,
frequency, channel and timestamps never create a new message. ACARS uses aircraft
registration/flight plus the three-character message number (acarsdec's trailing
block letter is removed; dumpvdl2 already separates `msg_num` and `msg_num_seq`),
so different blocks of one message count
once (without a message number, aircraft, label and text are used). VDL2 uses source
and destination addresses plus embedded ACARS identity, or raw message text;
non-ACARS frames without text use spacing alone. rtl_433 uses model/device ID and
decoded sensor fields; AIS uses vessel content; Meshtastic uses packet ID and
payload; paging with message content uses protocol, capcode, function and text;
empty or tone-only pages use spacing alone. Direwolf APRS uses source, destination
and the information field, excluding digipeater paths and other routing fields.
DSD uses protocol and
link fields (colour/access code, talkgroup, source, slot or callsign). Checked
DMR control bursts use spacing alone, including identical CC/slot repeats; voice
LC and other content-bearing evidence still require distinct content. Address-only
APRS output from multimon and
other DTOs without content use spacing alone. ADS-B retains
its local CRC/address checks and raw-frame duplicate rejection for Beast output.
For SBS output, the adapter emits one aircraft record per `MSG` line: `messageCount: 1`
is a per-line count, not a single-message aircraft snapshot. Confirmation relies on
readsb's own decoding and two independent messages of the same six-digit ICAO,
at least 2 s and at most 5 min apart in readsb's own time, with different full-line
content identities. The adapter carries the generated date/time (SBS fields 7–8),
or logged date/time (9–10) only when both generated fields are absent. Calendar and
clock values are validated; missing or malformed source time cannot confirm.
SBS has no timezone; the adapter normalizes its wall clock to UTC for intervals.
Receipt time and receipt delays never advance SBS confirmation. JSON records carry
`readsbFormat: "json"`; they need a cumulative count greater than one and a later
increasing count, with the same spacing measured in source time (`jsonSourceTimestamp`, derived from numeric
`now` epoch seconds minus nonnegative `seen` age). JSON snapshots without valid
source epoch/age cannot confirm. State is bounded to
4096 addresses per decoder/source epoch.
SBS/JSON inherit readsb's message validation policy. We could not verify offline
the CRC-correction/address-confirmation policy of the pinned readsb build
(`b499ecbd18dc4a2ec6098c31de31508017fa6190`); these records do not prove an
uncorrected CRC or independent address confirmation. The two-message guard above
does not establish those upstream guarantees.
Only configured local decoders with trusted receiver tuning count. For raw readsb
placements without a channel or configured frequencies, its protocol declaration
supplies the 1090 MHz target; the provenance index still requires an observed source
centre/rate covering that target (within 0.45 × sample rate), unchanged since decoder
start. Unknown or merely configured tuning and external-input decoders fail closed. Accepted ambient
identities reset known-protocol misses and record successful trial memory;
untrusted evidence does neither. Edge tracks use these same strict checks.

Point association requires the decode frequency inside the track's occupied
span, widened by a 2.5 kHz placement tolerance: reach = max(1.5 kHz, occupied
bandwidth / 2) + 2.5 kHz, with an exclusive boundary. The tolerance budgets
1 kHz decoder/raster agreement plus 1.5 kHz measured-centre error; 2.5 kHz is
less than half the tightest 12.5 kHz raster (6.25 kHz). Even with the minimum
half-span, reach extends at most 4 kHz beyond the measured half-width. This applies to paging,
APRS, digital voice, 25 kHz AIS/ACARS/VDL2 and wide LoRa alike: channel width
alone cannot attach a decode to a narrow neighbouring signal. A merged wide
track can contain several channels. ADS-B retains its separate nominal-frequency
centre tolerance of 500 kHz, inclusive.
The observation and decode must belong to the same receiver and tuning epoch.
The two-second margin on either side of the observation never crosses a retune.

rtl_433 uses its placed channel or capture span. A usable JSON frequency
estimate narrows matches to 60 kHz plus half the track's occupied bandwidth.
Near the capture edge the estimate is unreliable, so the whole detection span
is used. Activity rows also retain the estimate in Hz: JSON `freq` is MHz,
or `(freq1 + freq2) / 2` for FSK. Values must be finite numbers in the
usable tuner window (centre ± 0.8 × sample rate / 2); malformed or out-of-window
values fall back to the placed target, or leave no frequency when there is none.

When reaching candidates belong to different discoveries, a channel fragment
nested inside every other reaching track span takes precedence. Thus a merged
wide track covering two ACARS channels yields to each channel's own fragment;
without that fragment it receives the decode itself. A fragment on the other
channel does not reach the decode unless its measured occupied span already
covers it. ADS-B instead keeps nearest-wins: the
nearest reaching track is named, and tracks of different discoveries tied
within 1 Hz of that distance receive nothing. Other point multi-discovery
cases receive no decode. Point ambiguity is logged at most once
per decode, after interpretation; shared-confirmation lookups do not log.
Multiple observations of one discovery can receive point evidence except for
ACARS and VDL2, which keep ambiguous messages on the channel. rtl_433
requires exactly one qualifying observation. Ambiguous evidence cannot prime
shared confirmation.

Ambient observation lookups use a per-source sorted frequency index:
O(log n + k) per decode for n indexed observations and k candidates in the
queried frequency span, followed by O(k) time/source/ambiguity checks.
Track insertion, movement and removal update the index; sorted-array updates
can cost O(n). Closed observations remain indexed through the pairing
retention period, and merges use their current discovery IDs.

### Decode-anchored ADS-B

A verified on-air decode can identify an emission even when no spectrum observation
covers it. The explicit protocol list is currently **ADS-B only**. The normal ambient
confirmation rule still applies: a confirmed ICAO identity from distinct messages,
with the decoder's source and tuning verified as `commanded` or `relay`. One SBS
record, a repeated message, unverified tuning and external-input decoders cannot
create an anchor.

Every accepted confirmation for a protocol on the decode-anchor list goes to one `anchor: "decode"` discovery
per source, protocol and nominal channel (1090 MHz for ADS-B). Further confirmations
refresh that record, including after a restart. A source id change creates a new anchor. Its proof comes from accepted ambient
decodes. It does not imply a measured carrier: bandwidth, airtime and signal statistics
use numeric zero placeholders in the API because those measurements are unavailable
(`anchor: "decode"` identifies them as unmeasured). Decode anchors
never associate or consolidate with spectrum discoveries. Even if a qualifying wideband
observation opens later near 1090 MHz, further ADS-B confirmations refresh only the anchor.
Spectrum observations, including nearby spurs, remain unidentified by ADS-B.

The band label reads **ADS-B · N aircraft**. `aircraftCount` counts distinct confirmed
ICAOs seen in the inclusive last 60 seconds, with a ceiling of 4096 (the ambient
accepted-identity ceiling). The per-ICAO window lives only in memory, with one latest confirmation time per ICAO;
when full, the oldest entries leave first. No aircraft list is persisted in `Observation.decode`.
After restart, the count starts at zero and rebuilds from fresh confirmations. The anchor
has no individual aircraft identity. Count expiry runs even without further confirmations.
Journal entries and discovery events publish count changes or a new 10-second last-seen bucket,
limited to one write per anchor every 5 seconds, with a final latest-state flush on stop.
Removal journals a single delete.
Before rate limiting, writes are at most one per bucket plus one per count change
(confirmations bound increases; expiry bounds decreases). With rate limiting, a busy
minute uses at most 12 rate slots plus creation and final flush, independent of aircraft count.
The persisted anchor stays constant size. Identify at the exact canonical anchor frequency
with explicitly zero bandwidth (the anchor discovery’s unmeasured width) reports
“already decoded: ADS-B, N aircraft” without a trial only while its aircraft count is positive
or its last confirmation is within 60 seconds. Frequency-only requests and measured spectrum
targets run the normal trial. A stale anchor also runs the normal Identify trial and must
receive fresh qualifying spectrum evidence; the anchor itself supplies no measured track.
Without such a track, the trial waits for a signal and ends with no signal at its deadline.
Identify on a 1090 MHz spectrum
observation can receive fresh ADS-B confirmations only when its measured occupied bandwidth
is at least 250 kHz. Width filtering happens before choosing the nearest track, so a closer
spur cannot hide a wide track. Anchor trial memory records the first accepted outcome and
subsequent outcome changes, rather than counting messages as trials. Narrow carriers and
spurs cannot complete Identify as ADS-B.
Spectrum trial success is recorded only after the running Identify trial accepts the
confirmation for its target, epoch and deadline; the spectrum discovery remains
unidentified by ADS-B.
The inclusive window expires at confirmation time + 60,001 ms. There is at most one
timer per anchor, bounded by discovery capacity, cleared on removal and scanner stop.
Reads, snapshots and events share the last published state and revision. Pending count
changes publish within 5 seconds; a refresh that changes neither count nor the 10-second
last-seen bucket stays pending by design until another publication or the final flush.
After a crash, pending confirmations since the last publish are lost: up to 5 seconds
of count changes and lastSeenAt refreshes within the current 10-second bucket.
Observation count and lastSeenAt restore to their last published values; aircraft count
restarts at zero. This is a count of confirmed aircraft,
not every aircraft that produced a single message. Anchors use the same discovery
capacity, inactivity retention, Keep and Ignore rules as spectrum discoveries.

Why only ADS-B: `src/core/spectrum/pipeline.ts` integrates default 50 ms blocks and
has a sliding default 5 ms short path; FFT hop is `fftSize × (1 − overlap)` samples.
An approximately 120 µs ADS-B message occupies only 0.024 of a 5 ms window, about
16.2 dB integration dilution, before its broad pulse energy is spread across bins.
The live failure is therefore consistent with the detector missing these emissions.
AIS's approximately 26 ms burst spans several short windows, and rtl_433's OOK packet
trains can also trigger the short path (which specifically handles bursts up to
15 ms). Their short tracks may fail the channel gate's 100 ms burst / 300 ms normal
minimum, but an accepted ambient decode can already admit a pending observation.
Failing that gate is different from failing to open an observation: there is no
code evidence that all AIS or rtl_433 emissions structurally evade tracking, so
neither is in the anchor list. Sweeps observe only their current hop (default dwell
is settle plus three integration blocks); a missed off-hop transmission supplies
no verified decode and cannot create an anchor.

### Digital voice identity checks

A dsd-fme sync alone is a protocol hint. DMR VC\*/VC1–VC6, IDLE,
unlabelled bursts and R12U never confirm a color-code identity, even when
hundreds of bursts repeat it. They appear as DMR-like digital sync, not decoded,
and remain weak evidence. The most frequent sync-only color code may appear in
the summary as `CC 3 (unverified)`; it is never a `dmr-cc` identity. A DMR sync
row with no checked content (no verified TG/SRC, talkgroup or encryption) and no
color code, on one transmission only, is not shown as the discovery's `dmr` label
either: dsd-fme can sync on noise, so the discovery shows `unknown` until a second
transmission it keeps carries a DMR sync or decode, or a row carries checked
content or a color code. The row stays evidence, and the analog recorder still
reads it (see "Known digital or paging channels").

DMR needs two matching content-verified occurrences: a clean PI, VLC, TLC,
CSBK, MBCH, DATA or USBD burst, or checked voice link control carrying
both target and source. Pairing is by CC on the same channel across slots:
any checked burst type except voice LC carrying both TG/SRC can confirm at
least 2 seconds and at most 5 minutes apart, even with identical printed content.
These bursts may come from one keying (hang time or VLC + TLC); the spacing is
accepted for identification and does not prove independent transmissions.
Closer repeats count once and retain the first burst's time for the separation
check. Unchecked sync or CC-only hints never confirm. Voice LC with both TG/SRC
still requires distinct link content and uses the latest CC from its own BS
slot, or from the single MS channel, in its current burst sequence. Unknown CC,
sync loss, protocol changes and sequence timeout clear that association. Header and voice-LC
verification waits until the next DMR sync closes the burst (normally one burst
of latency); a non-DMR sync or any continuation CRC/FEC error rejects it.
Stop or silence timeout flushes unfinished headers and voice LC as unverified,
without TG/SRC evidence. A Key-line error also rejects the burst: voice LC can
print before a Key line and the later burst CRC result (`dmr_flco.c:403,778`,
`dmr_dburst.c:627`). Call start/end and talkgroup display still process LC
immediately. CRC/FEC
errors and `-RAS` output do not count. MBCC continuation bursts have no own
CRC and never confirm CC (dsd-fme ed1d1d6 `dmr_dburst.c:115–119,627`);
only the completed block is CRC-checked by `dmr_block.c`. MS prints CC before
slot-type decoding (`dmr_ms.c:676–686`), so header confirmation also requires
the closing DMR sync to print the same CC. Voice LC never borrows a CC from
a still-pending MS header; its checked TG/SRC remain usable with CC unknown.
`Sync: no sync` discards pending
headers, voice LC and CC context but does not split an active call by itself.
Checked voice LC with paired TG/SRC but no known slot CC remains weak
`digital-undecoded` evidence, with summary `DMR voice, TG/SRC verified, CC unknown`
and a `DMR` tag. It cannot become decoded/proven without a CC identity.
Later sync-only hints cannot replace this checked TG/SRC result; newer checked
TG/SRC evidence may replace it.
The interpreter retains at most 256 scoped TG/SRC voice-LC pairs, evicting oldest.
CACH/burst FEC errors
produce no evidence. Near the tuner centre, within the existing DC admission
guard, digital voice additionally needs paired checked voice link control with
both talkgroup and source before it can be decoded.

The same conservative rule applies to other dsd-fme protocols: P25 NAC and NAC/CC
remain unverified even beside a recognized frame type. In dsd-fme,
`dsd_frame.c:34–36` prints cached state, and `390–396` updates NAC/CC only
when BCH corrects the NAC. No supported output binds the printed NAC to the
current checked NID, so P25 identity stays unverified. NXDN accepts current RAN
on CRC-checked
FACCH2/UDCH output, including the exact ` RAN 03  FACCH2` spacing
(ed1d1d6 `nxdn_deperm.c:1390–1437`). CRC failure prints eight spaces instead
of RAN, so it supplies no identity. SACCH/CAC print cached RAN
(`nxdn_deperm.c:466,564,762`) and remain unverified. YSF FICH sync, unchecked
D-STAR MY headers and dPMR's cached channel code do not establish identities.
Unknown output formats default to unverified.

A `call_end` marked `flags.retuned` closes an announced digital call when
its raw IQ mixer disconnects. The scanner ignores these ends as evidence.

Persisted dsd-fme evidence requires explicit `contentVerified: true` provenance
in snapshots and journal replay before a restored identity can be decoded/proven. Legacy rows without it retain
only digital sync evidence and an unverified DMR color-code hint. Historical
stored discovery identities remain association history so restarting cannot join
previously separate families; they are not decode proof. Published identities and
saved call metadata require checked content: either the discovery’s persisted
verification flag or a retained checked decode proving its current protocol and
identity, including co-channel observations. Observation evidence sets the flag
so verification survives retention. A verified merge survivor adopts another record’s
identity only when that record has checked content for its identity. Merges preserve checked metadata and discard
unchecked call metadata and encryption flags before transferring provenance; identity, search and
encryption filters match the published values. Stored discoveries retain an internal
`contentVerified` flag for checked evidence whose observation was never retained or
has since been trimmed; this flag alone grants no decoded/proven observation proof.
Live evidence and restored evidence use the same normalization, so new snapshots
and journal replay reproduce the live store exactly. Replay uses the
original source epoch's tuner centre retained by the scanner, rather than the
narrow capture's channel centre. The capture index stores source and epoch but
not tuner centre; if that epoch's centre is no longer known (including bounded
history eviction), the DC guard conservatively requires checked voice LC.

### Wireless M-Bus ambient identification

Wireless M-Bus from the live rtl433 decoder uses the existing `ism` scanner
protocol and `ism-model` identity (`Wireless-MBus:<id>`). As for other rtl_433
devices, two distinct CRC-bearing messages must satisfy the existing source,
tuning-trust, timing and unique-observation association rules. Activity rows
use the more specific `wmbus` protocol. The narrow replay captures do not meet
the C/T uplink's 1.2 Msps minimum; identify these meters through live ambient
output. See [decoder setup](../DECODER-GUIDE.md#wireless-m-bus-meters-86895-mhz).

Wireless M-Bus meter IDs and readings are personal data, stored like other sensor IDs.
Validation so far uses synthetic fixtures; live meter decodes have not been observed.
