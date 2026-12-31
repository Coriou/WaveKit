# Optional native development

Run the WaveKit core with Node on your own machine, without Docker. IQ can come
from a local USB RTL-SDR dongle, a remote `rtl_tcp`/rtlmux host such as a
Raspberry Pi, or a recording. The [web app](WEB-APP.md) connects to the core's
API; the [terminal dashboard](CLI.md) is an optional second client.

The normal runtime uses the [Docker application](DOCKER-RUNTIME.md), which
bundles its decoder tools and requires no host decoder installation. The
commands below are optional native development and diagnostic paths.

## Start native development without hardware

Install Node.js 24 LTS (24.x or newer) and pnpm 10.28.0, then from the repository root:

```sh
pnpm install --frozen-lockfile
pnpm run doctor
pnpm start:local
```

This builds the workspace and starts the API at <http://127.0.0.1:9000> using
`config/local.yaml`. It starts with no sources or decoders and needs no Pi,
dongle, Docker, or native decoder binaries. An empty source/message list is
expected. Check `http://127.0.0.1:9000/health` and `/api/status`; Swagger UI is
available at `/docs`.

In a second terminal, start the web app against it:
`WAVEKIT_WEB_API=http://127.0.0.1:9000 pnpm --filter @wavekit/web dev` (see
[Using the web app](WEB-APP.md)). Use `pnpm dev:local`, or `make dev-local`, to
rebuild and restart on source changes. The optional terminal dashboard runs
with `pnpm dashboard`; `WAVEKIT_API_URL=http://127.0.0.1:9001 pnpm dashboard`
points it at a different API port.

For a custom DNS name such as `receiver.lan`, add the trusted page origin to
[`api.cors.origins`](API.md#cors) and restart the core. Loopback, IP addresses
and names such as `receiver.local` work without an extra entry.

## Protected mode locally

Protected mode stays opt-in. `pnpm start:local` remains legacy mode. To run the
real server on loopback with no Pi, dongle, Docker, or decoder binaries, build
once and start the protected development server:

```sh
pnpm run build
make dev-protected
```

`node scripts/dev-protected.mjs` is the same command. It reads
`config/dev-protected.yaml`, creates a throwaway private access directory,
provisions it with `node dist/access-command.js setup`, and starts protected
mode with `exposure: local-http`. The API, analog audio, and digital audio
origins are three distinct `http://127.0.0.1` ports. This is development HTTP
on loopback; it does not terminate TLS. See
[Protected runtime](API.md#protected-runtime-opt-in) for the configuration
fields.

When the server is healthy the command prints the three origins, the bootstrap
URL (`/api/access/bootstrap` on the API origin), a one-time pairing code, and
the private directory path. It does not print the machine credential. Ctrl-C,
SIGHUP, SIGQUIT, or SIGTERM stops the server and deletes that directory.
Closing the terminal sends SIGHUP; the command still stops the server and
deletes the directory. A server that
[loses its private directory](SECURITY.md#when-a-core-loses-its-private-directory)
exits with code 1, and nothing restarts it outside the image: start it again.

The optional `--keep` flag on `node scripts/dev-protected.mjs` keeps the directory after exit.
While the server runs, you can request a new code from another terminal even if you started it without `--keep`.

```sh
node scripts/dev-protected.mjs --pair --private-directory /path/printed/by/the/server --api-origin http://127.0.0.1:9473
```

With `--keep`, an agent can also get the machine credential as a private file
(mode `0600`, never printed) from that directory:

```sh
node dist/access-command.js machine-token --private-directory /path/printed/by/the/server --out "$HOME/.config/wavekit/machine-token"
```

The output directory must exist and must not be writable by group or others.
`--replace` overwrites only your own `0600` file. See
[Automation and agents](API.md#automation-and-agents).

`--api-port`, `--analog-port`, and `--digital-port` override the default ports
(API `9473`, analog `9474`, digital `9475`). `config/dev-protected.yaml` stores
those three as placeholders, which the script replaces. `0` chooses an
ephemeral port. Empty sources and decoders are expected. Enter the printed
code in a browser client that trusts the printed API origin; this command does
not serve a web UI.

## Use a USB RTL-SDR dongle on macOS or Linux

On a Mac with OrbStack, [`make usb`](DOCKER-RUNTIME.md#use-a-directly-connected-usb-dongle)
keeps the core and decoders in Docker. After `pnpm install --frozen-lockfile`,
run `pnpm --filter @wavekit/api-types build` once for the web app.
For a native core on macOS or Linux,
[run the three services separately](#running-the-three-services-separately).
Both paths need `rtl_tcp` on your PATH. macOS uses the system tools `ioreg`
and `lsof`. Linux needs `lsusb` (usbutils), `ss` (iproute2) and USB permissions.

With `make usb`, set the initial centre in Hz, rate in samples/s and gain
in dB once for both ends. The defaults are 446524920,
2048000 and 0 (automatic). Manual gain runs from 0.1 to 50 in 0.1 dB steps.
Use a sample rate in 225001–300000 or 900001–3200000.

```sh
RTL_TCP_FREQUENCY=433920000 RTL_TCP_SAMPLE_RATE=1024000 RTL_TCP_GAIN=30.5 make usb
```

The launcher also accepts `RTL_TCP_DEVICE`, `RTL_TCP_BIN` and `RTL_TCP_PPM`.
Leave `RTL_TCP_PORT` unset so each session picks a free random port. A fixed
port such as 1234 risks connecting the core to another SDR app that starts
while the receiver is absent. Port 5174 keeps this page's browser settings
separate from the development server on 5173.

A forced kill can leave processes running. If a fixed port is busy, the launcher
leaves it alone and reports the program and PID when visible. Stop your old
session or choose another port, for example `WAVEKIT_WEB_PORT=5175 make usb`.

| Service                 | Default port | Override                           |
| ----------------------- | -----------: | ---------------------------------- |
| USB receiver            |  20000–40000 | `RTL_TCP_PORT`                     |
| Core API                |         9000 | `WAVEKIT_API_PORT`                 |
| Web app                 |         5174 | `WAVEKIT_WEB_PORT`                 |
| Raw audio               |         8080 | `WAVEKIT_AUDIO_TCP_PORT`           |
| Tuner relay             |         4713 | `WAVEKIT_TUNER_RELAY__PORT`        |
| Live audio when enabled |         8081 | `WAVEKIT_LIVE_DEMOD__HTTP_PORT`    |
| Digital voice when used |         8082 | `WAVEKIT_DIGITAL_VOICE__HTTP_PORT` |

The supervisor checks USB every two seconds and the core polls status every second. Check
[`GET /api/sources`](API.md#get-apisources) for `verdict.code`. An unplugged
receiver gives `receiver-no-device`. If `rtl_tcp` cannot start, look for
`receiver-not-running` and read the terminal for the cause. A connection
without IQ for ten seconds gives `no-samples`. After a plug or replug,
`disconnected` can persist until the next TCP retry (up to 30 seconds).
A connected source shows `waiting` until the first samples arrive, then `ok`.
A saved feed pause still needs **Resume**.

### Running the three services separately

For a native core, use a terminal for each command.

```sh
make rtl-serve
pnpm start:rtl
WAVEKIT_WEB_API=http://127.0.0.1:9000 pnpm --filter @wavekit/web dev
```

`make rtl-serve` runs `pnpm rtl:serve`. It checks USB every five seconds,
waits quietly when unplugged and starts `rtl_tcp` again when the receiver
returns. It recognizes Realtek USB IDs `0bda:2838` and `0bda:2832`.
Both commands report **running** when the operating system shows that the
`rtl_tcp` process they started owns the listening socket. This check leaves
the single client slot free. A failed socket check is retried. If the tool
is missing, restore it and restart. Check the waterfall for samples.

With one supported radio, both commands pass index `0` to `rtl_tcp`. With
several attached they wait before opening one. Unplug the others or set
`RTL_TCP_DEVICE`, for example `RTL_TCP_DEVICE=1 make usb`. WaveKit passes
your index or serial directly to `rtl_tcp`. It does not check the choice
or remember a particular radio across replugs. Indices can change. For
predictable results, leave only the intended dongle plugged in.

For a receiver with a different USB ID that your `rtl_tcp` supports, use
`RTL_TCP_DEVICE=YOUR_SERIAL make rtl-serve`. With an explicit index or serial,
the standalone launcher lets `rtl_tcp` try it even when the USB check finds
no recognized radio. Automatic selection and `make usb` still require a
recognized radio.

If another app holds the receiver, close it. WaveKit retries about every ten
seconds when the device reports that it is busy. For other startup failures,
check the terminal, USB permissions and the path to `rtl_tcp` (`RTL_TCP_BIN`).
A wrapper must use `exec` so the same process owns the socket. If the program
fails to listen within 15 seconds, fix the reported problem and restart.
Unexpected exits get two retries at least one USB check apart. A minute of
continuous running resets that limit. If the selected radio returns after
those retries, WaveKit tries again even if another radio stayed plugged in.
Adding a receiver leaves a running one alone. When several receivers were
present at launch and one disappears, WaveKit restarts `rtl_tcp`, because only
`rtl_tcp` knows which one it opened: expect a short cut even if the other
receiver was unplugged. A radio the USB check does not recognize gives no sign
of its removal. After replugging it, stop and start `make rtl-serve` again.

Standalone `make rtl-serve` uses `127.0.0.1:1234` by default. The API stays on
port 9000. WaveKit uses the single client slot on `rtl_tcp`. Point a desktop
SDR client such as SDR++ or GQRX at WaveKit's relay on `127.0.0.1:4713`.
Port 4713 carries binary IQ.

`pnpm rtl:serve --help` lists settings. For example,
`RTL_TCP_FREQUENCY=433920000 RTL_TCP_GAIN=30 pnpm rtl:serve` starts on
433.92 MHz. When running separately, if you change the rate, port or centre, update
the corresponding source fields in your selected config as well. API tuner
commands can retune a live source. Ctrl-C stops each foreground service.

`config/local-rtl.yaml` enables the source and relay and starts live audio
disabled. It lists `decoders: []`, but WaveKit still adds the built-in decoders from
its catalogue; one whose binary is missing is left out instead of
stopping startup. Set `decoderPolicy.catalogue: false` to run only listed decoders. For audio,
install the compatible `csdr` described below, then enable `liveDemod` in a copy
of the config or through the web app or the live audio API.

## Connect to a Raspberry Pi

After the Pi installer finishes, stop the local API and run `pnpm start:pi`.
This uses `config/pi.yaml`, connects to `wavekit-pi.local:5555`, and polls the
Pi's status API. The local API stays on port 9000, so the web app command above
works with all three profiles. Use `pnpm dev:pi` for development.

If the Pi has a different hostname, edit a copy of `config/pi.yaml` and select
it with `WAVEKIT_CONFIG`; update both the source host and monitoring URLs.

On macOS, prefer the Pi's IP over `wavekit-pi.local` in that copy. When the Pi publishes no IPv6
address on your network, each `.local` lookup waits about 5 s for an IPv6 answer, and the source's
connect timeout is also 5 s, so every attempt times out before it dials (`Source connection timed
out after 5000ms`). `dns-sd -G v4v6 wavekit-pi.local` shows which records the Pi answers with.
Copies named `config/*.local.yaml` are git-ignored:

```sh
cp config/pi.yaml config/pi.local.yaml
# Replace every wavekit-pi.local with the Pi's IP, then:
WAVEKIT_CONFIG=./config/pi.local.yaml pnpm start:pi
```

macOS must also allow your terminal on the local network. Other checks, such as a source paused in
an earlier run and choosing the Pi's Ethernet link, are in
[Docker runtime](DOCKER-RUNTIME.md#when-the-pi-source-does-not-connect-or-drops-samples); they apply to a
native core too.
Decoders remain opt-in until their binaries and radio settings are configured.

## Select a configuration explicitly

```sh
cp config/local-rtl.yaml config/my-radio.yaml
# Edit sources and decoders in your copy, then:
WAVEKIT_CONFIG=./config/my-radio.yaml pnpm start
```

`WAVEKIT_CONFIG` selects a complete configuration and skips the default/custom
merge. A missing selected file fails with a clear error. Environment overrides
such as `WAVEKIT_API__PORT=9001` still take precedence. `start:local` and
`start:rtl` choose their respective profiles unless you set `WAVEKIT_CONFIG`.

Without an explicit selection, WaveKit loads `config/default.yaml` then
`config/custom.yaml` (or `/app/config` in a container). `config/dev_test.yaml`
contains the historical Pi address and container paths; it is an example for
that setup and is not selected automatically.

Activity recording is on by default; set `activity.enabled: false` (or
`WAVEKIT_ACTIVITY__ENABLED=false`) to turn it off. The database is
`<stateDir>/activity/activity.db` (`stateDir` defaults to `data`, override
`WAVEKIT_STATE_DIR`) and needs Node 24 with SQLite FTS5. See [API](API.md).

## Decoder capabilities

`pnpm run doctor` shows which executables are available in your current PATH;
`pnpm run doctor --json` provides the same inventory as JSON. Binary presence alone
does not validate hardware, compatible tool versions, or Python dependencies.

| Task                                  | Decoder           | Native dependencies used by WaveKit                                   |
| ------------------------------------- | ----------------- | --------------------------------------------------------------------- |
| FM/AM/SSB listening                   | Live demodulator  | `csdr`                                                                |
| ISM sensors/remotes, full source rate | `rtl433`          | `rtl_433`                                                             |
| ISM sensors/remotes, with decimation  | `rtl433`          | `csdr`, `rtl_433`                                                     |
| Pagers/data                           | `multimon-ng`     | `csdr`, `sox`, `multimon-ng`                                          |
| DMR/P25/other digital voice           | `dsd-fme`         | `csdr`, `sox`, `dsd-fme`                                              |
| ADS-B                                 | `readsb`          | `readsb`                                                              |
| ACARS                                 | `acarsdec`        | `csdr`, `sox`, compatible stdin-capable `acarsdec`                    |
| VDL2                                  | `dumpvdl2`        | `csdr`, compatible stdin-capable `dumpvdl2`                           |
| AIS                                   | `ais-catcher`     | `csdr`, `AIS-catcher`                                                 |
| APRS/AX.25                            | `direwolf`        | `csdr`, `sox`, `direwolf`                                             |
| LoRa/Meshtastic                       | `lora-meshtastic` | `csdr`, Python wrapper, GNU Radio/gr-lora_sdr and Python dependencies |

### Native rtl433 without csdr

`rtl433` bypasses its csdr stage when `inputSampleRate` and `targetSampleRate`
match. Both values must equal the source's actual sample rate. For example,
copy `config/local-rtl.yaml` and replace its `sources` and `decoders` with:

```yaml
sources:
  - id: local-iq
    type: rtl_tcp
    host: 127.0.0.1
    port: 1234
    caps:
      kind: iq
      format: U8_IQ
      sampleRate: 2048000
      centerFreq: 433920000
      exclusive: false
decoders:
  - id: ism-sensors
    type: rtl433
    enabled: true
    sourceId: local-iq
    options:
      inputSampleRate: 2048000
      targetSampleRate: 2048000
      outputFormat: json
```

Keep the profile's other settings, including `liveDemod.enabled: false`. Start
native `rtl_tcp` at the matching frequency and sample rate:

```sh
RTL_TCP_FREQUENCY=433920000 RTL_TCP_SAMPLE_RATE=2048000 pnpm rtl:serve
# In another terminal, select your edited config:
WAVEKIT_CONFIG=./config/my-radio.yaml pnpm start
```

The decoder command is `rtl_433 -r cu8:- -s 2048000 -F json -Y autolevel`; it
processes the full IQ stream without resampling, and `-Y autolevel` sets the
detection level from the measured noise so weak bursts still decode (see
[DECODER-GUIDE.md](DECODER-GUIDE.md) to set a level of your own). This example sets up the processing path;
receiving sensor messages depends on the actual signals and enabled protocols.
A Pi source can use the same decoder options with its matching source ID and
sample rate.

When used, csdr pipelines require the **jketterl/csdr v0.18+ command interface** (`csdr convert`,
`csdr firdecimate`, etc.). The older ha7ilm command interface is incompatible.
The Dockerfile builds the required tools and decoder forks. Several aviation
decoders need those forks rather than arbitrary system packages. LoRa currently
expects its wrapper at `/usr/local/bin/lora_meshtastic_decode.py`, as installed
in the container. Consult [decoder status](DECODER_STATUS.md),
[the decoder guide](DECODER-GUIDE.md), and [ADS-B setup](ADSB.md).

One dongle receives one center frequency and sample window at a time. Consumers
can share that window, but unrelated bands such as 433 MHz sensors and 1090 MHz
ADS-B require retuning between tasks or additional dongles. A `recording`
source is useful for offline testing; use raw data that matches its declared
format and sample rate. See [fixtures](../fixtures/README.md).

## Use or recover a Raspberry Pi SDR host

WaveKit runs on this computer while the Pi supplies IQ over the network. The
[`@wavekit/sdr-host` container](../packages/sdr-host/README.md) bundles `rtl_tcp`,
rtlmux, and its status API, so no host-side `rtl_tcp` installation is needed.
See [SDR host setup](SDR-HOST-SETUP.md) for installation and recovery.

When the Pi is available, copy the local RTL profile, set the source host to the
Pi's address and its port to 5555. Optionally enable the SDR host poller and
set `sdrHost.apiUrl` / `sdrHost.rtlmuxStatsUrl` to its status endpoints. If the
Pi has both Wi-Fi and a cable, `sdrHost.endpointSelection: auto` lets core move
the IQ stream to its verified Ethernet address (see
[SDR host setup](SDR-HOST-SETUP.md#wired-ethernet-next-to-wi-fi)). Select
that config with `WAVEKIT_CONFIG`. For a directly connected dongle, select the
local RTL profile instead.

## Development

```sh
pnpm build
pnpm typecheck
pnpm test
pnpm lint
make help
```

Build and startup scripts build workspace libraries before using them. The
native development watcher completes an initial build before launching Node.
Container workflows and fixture tools are listed in `make help`; see
[Docker setup](DOCKER-SETUP.md) and [scripts](../scripts/README.md).
