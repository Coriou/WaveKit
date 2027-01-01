# Signal discovery scanner

<a name="what-it-does-and-does-not-do"></a>

Use the **Scanner** drawer to find active frequencies. WaveKit groups repeated
transmissions into a **discovery**. Open one to see when the signal was on air,
what WaveKit could identify and whether you can listen to it.

[Watch here](#watch-here) · [Scan a band](#scan-a-band) · [Read the results](#read-the-results) ·
[Recordings](#recordings) · [Settings](#settings) · [Limits](#limits) · [Troubleshooting](#troubleshooting)

## Watch here

Start here if you are listening to a net or want to keep a decoder running.
The **window** is the slice of spectrum your receiver can hear at once.

1. Tune to the part of the band you want to watch. Check that the waterfall is moving.
2. Open **Scanner** in the [web app](WEB-APP.md#drawers) or press `G` then `C`.
3. Check **Watch here**. It is on by default for eligible receivers. If it is off,
   switch it on. If the switch is unavailable, check your access and the
   `scanner.passive.enabled` setting. The row shows the span you are watching.
4. Wait for a transmission. Open a row to see its evidence and history.
   Choose **Show weak activity** at the bottom of the list to include signals
   without firm evidence. If the list is empty, [check for weak signals](#troubleshooting).

Watch here never moves the receiver. If you tune elsewhere, it follows you.
While a sweep is open, **Show plan** takes the place of Watch here.
With **View only** access you can follow a scan but cannot change it.

In the [terminal dashboard](CLI.md#scan), press `6` for **Scan**, `s` to change
source and `d` for discoveries. Press Enter for details. Start sweeps in the web
app or through the [scanner API](API.md#scanner).

## Scan a band

A **sweep** moves a controllable rtl_tcp receiver through one or more ranges.
Each tuning position is a **hop**. A full pass visits all the hops.
For a one-hop PMR446 or dPMR446 sweep, the receiver can tune 50 kHz beyond
the band when all channels still fit. This keeps the receiver’s centre spike
away from the middle channels.

1. Choose **Scanner → Scan a band**. Pick a preset, or select **Add** and drag
   across the ruler. For a first scan, try a short range around a local repeater.
   For example, enter `145.750` and `145.850` as the edges in MHz.
2. Check the edges, channel spacing and protocols. Leave the protocols open
   if you do not know what is transmitting. Use **Skip** on the ruler to leave
   out a busy part of the band.
3. Open **Options**. Start with **Normal** sensitivity. Set **Stop after** to
   **10 min** to give quiet stations time to transmit. Check **Record calls**
   before you start.
4. Read the preview. **One hop** means the receiver stays there after tuning.
   Otherwise the preview estimates a full pass. Holding on active channels
   can make a pass take longer.
5. Check who will lose reception. A sweep pauses decoders on that source,
   including ones started by hand. Live audio follows the sweep. If that is
   acceptable, choose **Start · takes the receiver**. If the warning changes,
   check it again before confirming.
6. Follow **This scan**. Use **Show plan** to see where the receiver is.
   To change the edges or channel spacing, stop the scan and make a new plan.

### Pause, resume or stop

The tuner row has the scan controls. Hide the plan if it covers them.

- **Pause** stops the scan at its current position. It keeps the receiver and
  the decoders stay paused. **Resume** continues the scan. If WaveKit refuses
  to resume, the scan stays paused even after a restart.
- If you tune away, the scan gives up the receiver. By default it can return
  after 60 seconds of idle time. Choose **Stay here** to keep it paused.
  If resuming would interrupt someone new, check the warning first.
- **Stop the scan** (the square button) ends the job and releases the receiver.
  WaveKit restores the settings it changed when it knows their previous values.
  A manual tune takes priority over a pending restore.

If you resume the receiver feed without restoring its tuning, WaveKit forgets
the settings it saved before the scan. Stopping the scan later cannot bring
them back. Choose **Resume scan** when you want the sweep to retune.

## Read the results

**This scan** lists hits from the current sweep. **New only** narrows it to
discoveries first found by this job. **All discoveries** includes earlier scans
and background reception. Search by frequency, protocol, colour code or pager
address. A hit is one observation of a signal. A station can have many hits.

Open a hit in **This scan** to see its actions. Choose **Details** to see
the measurements. In **All discoveries**, open the row directly.

**12.5 kHz wide** describes how much spectrum the signal occupied.
**SNR 24 dB** means the best signal was 24 dB above the noise. It may be
weaker now. **First heard** tells you when WaveKit first logged it.

| What you see                          | What it means                                                                                                                             |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Weak activity or a likely signal type | WaveKit has a clue from the shape of the signal or its frequency. It still needs confirmation.                                            |
| Carrier only                          | A signal was present. WaveKit found no voice or decoded message.                                                                          |
| Digital, not decoded                  | The signal looks digital. WaveKit could not identify it. The row can list the decoders tried or say **no decoder available** if none ran. |
| Analog FM voice                       | WaveKit heard speech. A CTCSS frequency or DCS code, when shown, is the squelch tone or code it detected.                                 |
| DMR decoded                           | Checked messages agreed on the colour code. A sync or an unverified colour code alone is weaker evidence.                                 |
| Receiver spur                         | The line moves with the receiver tuning. **Possible spur** means WaveKit is still checking it.                                            |

The row shows the strongest evidence the discovery has, which can come from an
earlier transmission. A name you add takes precedence. Check the evidence below
it. After a restart, a signal may return to weak activity until heard again.

### Listen, identify or save

- **Listen** plays live audio. If the signal is outside the window, the app
  tunes there first. This can pause a sweep. A burst may already have ended.
- For another check, end the sweep, bring the signal into the tuned span and
  choose **Identify again**. Identify leaves the tuner where it is. A voice
  trial can hear speech without decoding a tone.
- **Save frequency** adds a tuning shortcut. **More actions → Keep** protects
  the discovery from ageing out. Wait for confirmation before stopping the
  core. If a change appears but WaveKit cannot confirm it was saved, check
  the discovery again after restarting.
- **Skip** on a hit leaves that frequency out of this scan. **Ignore** blocks
  listening and further probes for the discovery. It tells current and future
  sweeps to skip that frequency on each receiver that heard it.
  [Skip limits](engineering/scanner-rules.md#ignore-skips-sweeps) apply if too
  many channels are ignored or the plan would be empty.
  To undo **Ignore**, expand the **ignored** group in **All discoveries**,
  open the row and choose **More actions → Stop ignoring**.

## Recordings

Open [Recordings](WEB-APP.md#playing-recordings) to play saved audio. **Activity**
also links to kept scanner recordings. A hit does not guarantee a file.
The [recordings API](API.md#get-apirecordings) groups readings by the active
band plan's channel centres using the scanner's tuning rules. Each file keeps
its measured frequency.

- WaveKit can record narrow FM voice in the background and during a sweep.
  The wideband recorder needs unsigned 8-bit IQ at 48 kS/s or faster. It does
  not record AM. A retune can cut a call short. Long calls can have several parts.
- Loud, steady hiss can enter [noise quarantine](engineering/scanner-rules.md#noise-quarantine)
  even when the channel carried voice earlier. A quiet run of 300 ms
  protects short replies from this check.
  Several overlapping detections of the same hiss no longer protect it as voice.
  A joined call’s own tone, measured voice or decode still protects the file.
  A short reply also keeps its overlap protection if at least eight of the
  fifteen 20 ms blocks in any gap-free 300 ms interval are quieted.
  Without that majority, a file with at least one full three-second window
  can still qualify as noise if the whole file has no detected pitch and
  no burst lasting three frames or longer.
  The recorder can wait up to 26 seconds for evidence from the joined call.
  A very weak reply can be lost if the machine stops during that wait.
  Check noise quarantine promptly for missing replies.
- The scanner measures CTCSS and DCS on the part of the signal saved in each
  file, before filtering out low frequencies for playback. A trimmed lead or
  a discarded tail cannot supply the file’s tone. Calls joined in one file
  share one reading. The last confirmed DCS code takes priority over CTCSS.
- A clear 2,400 or 4,800 baud clock can identify a digital signal in a kept file.
  The **Digital signal** label requires at least one second of clocked audio for
  this check. WaveKit looks for that clock in quiet passages and in runs
  of consecutive pitched frames anywhere in the file. Loud hiss can
  surround the burst. Very short replies can escape this check. A steady
  2,400 Hz tone in hiss can mimic a clock even at 6 dB carrier-to-noise.
  A 2,800 Hz tone between stretches of hiss can also get this label.
  This check only labels files that pass admission. A protocol name
  requires a confirmed decode.
- A kept file also says whether a clear voice was found in it. This only folds
  neighbouring rows in the [lists](WEB-APP.md); a weak, distant voice can be
  folded too, and no file is discarded because of it.
- The [digital voice service](DIGITAL-VOICE.md#call-recordings) records calls
  it can verify as clear. WaveKit does not decrypt calls. The scanner's own
  [probe files](engineering/scanner-rules.md#digital-voice-recordings) are unavailable for playback.
  In Docker, the decoder adapter creates each new probe folder with
  [recording access](DOCKER-SETUP.md#decoder-permissions) for the decoder.
  WaveKit limits these files across discoveries to 1% of the recordings quota
  or 1 MiB, whichever is smaller. Each file counts for at least 16 KiB.
  A 1 MiB quota leaves too little room for even one probe file. Kept or unresolved files can fill the allowance indefinitely.
- **IQ analyses** counts attempts to identify signals from short samples.
  In protected mode WaveKit normally replays these samples and discards them.
  [Saving burst IQ files](engineering/scanner-rules.md#burst-iq-capture-fixtures)
  is a separate job option, off by default. These files can contain identifiers.

### Check a folder offline

From a source checkout with workspace dependencies built, run
`node scripts/judge-recordings.mjs <folder>` with Node 24. It reads mono
8 kHz, 16-bit PCM WAV files up to 2 MiB in that folder and its subfolders.
Each JSON line gives the zero-based row in sorted path order, a verdict
and measurements. Paths are omitted. An unreadable or unsupported file
gives `invalid`. The command changes no files.

The command uses the recorder’s audio checks with admission enabled.
It ignores channel history, tones, joined calls and pre-trim samples,
so a stored verdict can differ. `noise` means quarantine and `digital`
means a symbol clock. `s24` and `s48` give the peak strengths in dB within
±3 Hz of each clock. `offset24` and `offset48` give the offsets in Hz.
For each rate, `burst24` and `burst48` show the longest run, its `start`
and duration (`seconds`) in seconds, mean `coherence` and `offset` in Hz.
For runs lasting at least one second, `uncovered` counts 20 ms blocks
that lack clock support and are quiet or overlap consecutive pitched
frames. More than two uncovered blocks disqualify that clock. Even one
uncovered pitched block (`uncoveredPitch`) disqualifies it. The other rate
can still qualify. `toneShare` gives the largest fraction of run power in a steady
tone near half the clock frequency or its reflection about 2 kHz.
Each block is weighted by the number of qualifying half-second windows
covering it. A `toneShare` of 0.28 or more at either rate rules out both clocks.
`digital` reports whether the clock qualifies. The final verdict also checks
admission and speech evidence. In the audio readings,
`per` is the pitched share, `top` is the 90th percentile minus the median
in dB and `heard` is the speech reading (1 or 0). A missing measure is null.
`rnew` and `joinedNoise` give the quarantine test alone for no join and
an indexed join without proof. `pitchedRun` flags consecutive pitched frames and
`quietPitched` counts pitched frames on the quieter carrier.
`quietedMajority` flags eight or more quieted blocks within any 15
consecutive blocks of audio without a gap.

Two independent readings cover the whole WAV and do not affect the verdict.
`wavTone` runs the tone detectors on the saved samples. The scanner records
audio high-passed at 300 Hz, so `residualTone` also tries to recover the
attenuated signal below 300 Hz. Neither has the original detector input.
A null reading means the check could not confirm a tone. It cannot rule one out.

For CTCSS, `hz` gives the frequency, `share` the fraction of half-second
blocks won and `longestBlocks` the longest winning streak (250 ms hops).
For DCS, `code` and `polarity` give the last confirmed code, `share` the
fraction of file time covered by its confirmed words at 134.4 bits/s and
`longestWords` the longest matching run. A confirmed DCS code takes priority.
`strengthDbfs` estimates the level of the winning CTCSS line or the RMS of
the confirmed DCS bit averages. It is relative to full scale in the audio
being checked. Residual levels can include amplified noise and other audio.

## Settings

| In **Options**              | When to use it                                                                                                                            |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Hold on activity            | Stay longer on active channels. Turn it off to revisit other frequencies sooner.                                                          |
| Record calls                | Turn this off to keep listening without saving calls from this job’s probes. Other jobs and independent decoders keep their own settings. |
| Just find signals           | Map activity without starting this job's decoder probes. Running decoders can still identify a signal.                                    |
| Skip what decodes elsewhere | Leave out channels already covered by a running decoder. Check the preview for skips.                                                     |
| Sensitivity                 | Try **Low** for fewer false alarms or **High** for weaker signals. High uses longer detection blocks and can miss short bursts.           |
| Stop after                  | Choose one pass, 10 minutes, an hour or no time limit.                                                                                    |

### Presets and bandplans

Presets fill in the plan. Check the frequencies before pressing Start. The
available bands depend on the region and enabled band plans. **Save as preset**
keeps your ranges, spacing, protocols and skips for another scan.
See the [regional frequency table](engineering/scanner-rules.md#presets-and-bandplans).

### Jobs

For automation, preview the job with [POST /api/scanner/plan](API.md#post-apiscannerplan).
Send the same body to [POST /api/scanner/jobs](API.md#post-apiscannerjobs) to start it.
The API uses **hertz**. This example watches the current window for ten minutes
without moving the receiver.

```json
{ "mode": "in-window", "stop": { "afterMs": 600000 } }
```

The [job fields](engineering/scanner-rules.md#jobs) control one scan.
The [scanner settings](engineering/scanner-rules.md#settings) include background
scanning, CPU limits and storage. Saved runtime overrides take precedence over
the configuration file. Check [effective settings](API.md#get-apiscannersettings)
before editing the file.

On restart, WaveKit registers all saved jobs before saving their updated
states. An interrupted restart keeps the jobs you paused, too.

Before listening starts, WaveKit also checks every stored recording, 16 at a
time. A large history makes this start longer. If a recording whose files were
incomplete is restored before its cleanup, it stays available.

If [scanner status](API.md#get-apiscanner) shows `retentionPaused: true`,
WaveKit could not read the saved limits in `settings.json`. It keeps existing
finds and files instead of expiring them under fallback limits. At capacity,
a new find must wait. Recording, free-space checks and cleanup of temporary
files continue. Restore the file and restart, or save all eight storage
settings together to replace the overrides.

If WaveKit cannot read `jobs.json` or safely set aside a damaged copy,
it leaves the file in place and refuses new saved jobs. Passive scanning
continues. Check access to the file, recover it if needed and restart.

<a name="honesty-and-limits"></a>

## Limits

One receiver hears one window at a time. A short transmission can start and
finish while the sweep is elsewhere. Even a pass showing 100% only means
that the receiver visited each hop. For a brief beacon, park on its frequency
or use **Watch here**.

Detection needs an IQ feed. A waterfall can show a faint line that never
lasts long enough or rises far enough above the noise to become a discovery.
When the tuning is unverified, treat the frequency as uncertain. The scanner
waits for reliable tuning before recording analog audio.

## Recovering history

If the snapshot disappears after cleanup, WaveKit can detect the loss from
the sequence saved before pruning. Older installations can also show signs
of earlier history in discovery folders or a snapshot set aside during repair.
An older store with no remaining traces looks like a first start.

When the snapshot is missing or an entry is damaged after the last good snapshot, Scanner
shows a warning and protects recordings already on disk. Listening and new
recordings can continue. The recording limits apply separately to new files.
The free space limit still applies to the whole disk. If a torn final entry has
a newer sequence number and discovery files remain, WaveKit protects them
before trimming the entry. A fragment without a sequence number alone
does not raise the warning.

Stop WaveKit and preserve the entire scanner directory before attempting a
repair. The original journal and any surviving snapshot are in `.history-recovery/`.
Restore the original base and the corrected journal together, including the
newer parts written since the incident. Restart to verify the repair.
The warning clears automatically when the original snapshot matches,
the journal covers the missing entries and newer changes, and replay
preserves the Keeps. If no original snapshot survived, WaveKit cannot
verify a replacement from its sequence number alone. An edit made during
recovery can also overwrite a restored Keep on the same discovery. In
either case, protection stays on. Check the Keeps before accepting.

If you cannot recover everything, check the discoveries and mark the ones
you still want to keep. **Accept recovered history and resume cleanup** in
Scanner removes the recovery copy and allows older unkept files to expire.
Acceptance saves a new snapshot before releasing protection. If cleanup
is interrupted, WaveKit retries removal on restart. Ordinary settings
changes leave the warning in place. Earlier analog
operations can be reviewed again after restart.

Each copy contains the available snapshot, journal and a list of protected
names. It does not duplicate recordings. WaveKit requests copy-on-write
clones where supported and keeps the copies independent of repairs to
the originals. Each copy is limited to 12 GiB and requires at least 2 GiB
free after copying. Interrupted copies are discarded on restart.
The scanner area in [storage status](API.md#get-apistorage) includes
recovery files in its total. A second incident protects newer recordings in a second copy
and invalidates the earlier acceptance action. A verified repair of both
incidents clears the warning. If WaveKit cannot secure the copies, it opens
history read-only. Free space or restore a verified copy and restart. Never remove the recovery directory to dismiss the warning.

## Troubleshooting

If Scanner says **WaveKit could not read scanner history**, check that WaveKit
can read `discoveries.json`, list `journal/` and read every part inside it.
Check free space for a recovery copy and check the disk if reads time out.
Leave these files in place and restart when access returns. Scans, saved changes, backups and scanner cleanup wait until
then. You can still listen, view spectrum and follow live decodes in Activity.

Large histories now load and save in parts. On the first upgrade, leave room
for a [backup](engineering/scanner-rules.md#upgrade-and-rollback) and a full
temporary copy of the snapshot. After an interruption, a save reuses the
temporary name for the same process ID and, for worker saves, request ID.
Only a core holding the state lock cleans up other abandoned snapshot files.

A repeated discovery ID or observation ID makes the snapshot unreadable.
WaveKit leaves the file in place and may show only finds it could recover
from the journal. Keep the originals and restore a verified copy. An older
version may be unable to open a large history.

If Scanner says **A newer WaveKit saved this state**, the core is running read-only.
Nothing was deleted. You can still listen. [Install the newer version again](DOCKER-RUNTIME.md#when-wavekit-says-a-newer-version-saved-the-state)
to resume scanning and saving.

If Scanner says **WaveKit could not save the state format**, check free space and
permissions on the state directory, then restart. You can listen while scanning
is paused. An unavailable job count means the core could not read saved jobs.

| Problem                  | What to check                                                                                                                                                                                                                                                                                                   |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No hits                  | Check the feed and tuned span. Wait for a transmission. If you see **Nothing matches**, choose **Clear search**. Weak signals are hidden by default. If the list stays empty and **Show weak activity** is missing, check [`GET /api/scanner/discoveries?evidence=weak`](API.md#scanner-evidence-and-activity). |
| Short calls missing      | Narrow the scan or watch one window. Turn off **Hold on activity** if one busy channel delays the rest.                                                                                                                                                                                                         |
| Scanner is off           | Check `scanner.enabled`. A busy host can also pause background scanning. Check the passive status in [GET /api/scanner](API.md#get-apiscanner).                                                                                                                                                                 |
| Sweep will not start     | Check that the source is sending IQ and supports tuning. A relay client such as SDR++ may control the receiver.                                                                                                                                                                                                 |
| The whole band lights up | Lower the gain and compare. A strong local signal can overload the receiver even without a clipping warning.                                                                                                                                                                                                    |
| Missing FM recording     | Check free space and [recorder decisions](API.md#get-apiscannerrecorderdecisions). Check [noise quarantine](engineering/scanner-rules.md#noise-quarantine) promptly for short replies mistaken for noise.                                                                                                       |

## Scanner reference

The [engineering notes](engineering/scanner-rules.md) explain the rules and measurements.
Use these links to look up a specific result or setting.

- **Receiver** · <a name="modes"></a>[Modes](engineering/scanner-rules.md#modes) ·
  <a name="in-window"></a>[In-window](engineering/scanner-rules.md#in-window) ·
  <a name="passive-job"></a>[Passive scanning](engineering/scanner-rules.md#passive-job) ·
  <a name="sweep"></a>[Sweeps](engineering/scanner-rules.md#sweep) ·
  <a name="spectrum-and-waterfall"></a>[Waterfall](engineering/scanner-rules.md#spectrum-and-waterfall)
- **Job settings** · <a name="per-range-settings"></a>[Per range](engineering/scanner-rules.md#per-range-settings) ·
  <a name="editing-a-running-jobs-ranges"></a>[Live edits](engineering/scanner-rules.md#editing-a-running-jobs-ranges) ·
  <a name="signals-only"></a>[Signals only](engineering/scanner-rules.md#signals-only) ·
  <a name="ignore-skips-sweeps"></a>[Ignored channels](engineering/scanner-rules.md#ignore-skips-sweeps)
- **Tuner control** · <a name="lifecycle"></a>[Job states](engineering/scanner-rules.md#lifecycle) ·
  <a name="takeover-and-impact"></a>[Takeover](engineering/scanner-rules.md#takeover-and-impact) ·
  <a name="tuner-restore"></a>[Restore](engineering/scanner-rules.md#tuner-restore)
- **Results** · <a name="discoveries-evidence-and-storage"></a>[Discoveries](engineering/scanner-rules.md#discoveries-evidence-and-storage) ·
  <a name="hit-statistics"></a>[Hit counts](engineering/scanner-rules.md#hit-statistics) ·
  <a name="how-a-signals-class-is-measured"></a>[Signal classes](engineering/scanner-rules.md#how-a-signals-class-is-measured) ·
  <a name="detection-quality-admission-association-and-data-bursts"></a>[Detection quality](engineering/scanner-rules.md#detection-quality-admission-association-and-data-bursts)
- **Identification** · <a name="listening"></a>[Listening](engineering/scanner-rules.md#listening) ·
  <a name="channel-gated-discovery-and-replay"></a>[Channel gate and replay](engineering/scanner-rules.md#channel-gated-discovery-and-replay) ·
  <a name="identification-from-running-decoders"></a>[Running decoders](engineering/scanner-rules.md#identification-from-running-decoders) ·
  <a name="digital-voice-identity-checks"></a>[Digital voice](engineering/scanner-rules.md#digital-voice-identity-checks) ·
  <a name="decode-anchored-ads-b"></a>[ADS-B](engineering/scanner-rules.md#decode-anchored-ads-b) ·
  <a name="wireless-m-bus-ambient-identification"></a>[Wireless M-Bus](engineering/scanner-rules.md#wireless-m-bus-ambient-identification)
- **Recordings** · <a name="analog-voice-recordings"></a>[Analog voice](engineering/scanner-rules.md#analog-voice-recordings) ·
  <a name="digital-voice-recordings"></a>[Digital voice](engineering/scanner-rules.md#digital-voice-recordings) ·
  <a name="noise-quarantine"></a>[Noise quarantine](engineering/scanner-rules.md#noise-quarantine) ·
  <a name="iq-capture-on-detection"></a>[Automatic IQ capture](engineering/scanner-rules.md#iq-capture-on-detection) ·
  <a name="burst-iq-capture-fixtures"></a>[Burst files](engineering/scanner-rules.md#burst-iq-capture-fixtures)
- **Maintenance** · If the log says **Preparing scanner history**, wait for the backup.
  Listening, Activity and recording start automatically when it finishes.
  If WaveKit starts with saving paused, check
  [scanner status](API.md#get-apiscanner) and follow the
  [backup recovery steps](engineering/scanner-rules.md#upgrade-and-rollback).
  If the marker could not be read, restore access and restart WaveKit.
  If `stateBackup.unverified` is true, at least one backup may be incomplete.
  Preserve the originals. Only a complete backup is suitable for rollback.
  <a name="rolling-back-across-versions"></a>Before a downgrade,
  [preserve the current state and work on a separate copy](engineering/scanner-rules.md#rolling-back-across-versions).
  Check the [AM backup warning](engineering/scanner-rules.md#am-backup) and
  [restore the pre-upgrade backup if the state format changed](engineering/scanner-rules.md#upgrade-and-rollback).
  Move native digital call WAVs out of the older core's reach, or use a build
  with the current checks: an older core can play calls that this version blocks.
  Starting an older core first can break links to recordings and let WaveKit
  delete them by age. Then check the [four later changes](engineering/scanner-rules.md#rolling-back-across-versions).
  <a name="rules-as-implemented-spec-wording-notes"></a>[Implementation notes](engineering/scanner-rules.md#rules-as-implemented-spec-wording-notes) ·
  <a name="known-limitations"></a>[Known limits](engineering/scanner-rules.md#known-limitations)
- **Validation** · <a name="quality-benchmark"></a>[Quality benchmark](engineering/scanner-rules.md#quality-benchmark) ·
  <a name="truth-scorecard"></a>[Truth scorecard](engineering/scanner-rules.md#truth-scorecard) ·
  <a name="why-a-dmr-band-scan-found-only-heard-signals"></a>[DMR investigation](engineering/scanner-rules.md#why-a-dmr-band-scan-found-only-heard-signals)
