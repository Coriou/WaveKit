# Docker Setup

Reference for WaveKit's Compose profiles, image builds and protected mode.
To simply run WaveKit with a Raspberry Pi or a USB dongle, start with
[Docker runtime](DOCKER-RUNTIME.md). For native (non-Docker) iteration see
[native development](LOCAL-SETUP.md).

## TL;DR

- `make app-up` — the normal runtime: the `app` profile, one `final-core`
  container, ports published on `127.0.0.1`. See [Docker runtime](DOCKER-RUNTIME.md).
- `pnpm dev` — native esbuild watch + node --watch against `src/index.ts`.
  No Docker required.
- `make docker-build` — produce the three default images via `docker buildx
bake --file docker/bake.hcl default`.

The `dev`, `prod-*` and `demod-test` profiles below are optional. The `dev`
and `prod-*` profiles start an SDR++ server next to the core, but they do not wire
it up: the core reads `config/default.yaml`, which has `sources: []`. To use that
server, add a source for it (host `sdrpp-server` or `wavekit-sdrpp-prod`, port 5259,
IQ caps) to a config file and point `WAVEKIT_CONFIG` at it.

## Native dev loop

`pnpm dev` runs `concurrently` against two parallel watchers:

- `dev:build` — esbuild rebuilds `dist/index.js` on every `src/**/*.ts`
  change (~150 ms).
- `dev:run` — `node --watch dist/index.js` restarts the process on every
  rebuild (~300 ms).

Total edit-to-restart latency on a current laptop is under 2 seconds. The
Docker daemon does not need to be running. This is the default iteration
loop for any change to TypeScript code, including decoder integration logic
under `src/decoders/`.

Prerequisite: an SDR source reachable from the host. Configure via
`config/<active>.yaml` (`default.yaml`, `dev_test.yaml`, etc.) or via
`WAVEKIT_SOURCES_*` env vars. `pnpm dev` does NOT start an SDR source — it
expects an `rtl_tcp` server (a USB dongle, or a Raspberry Pi SDR host) to be
listening, locally or remotely. `make dev-rtl` and `make dev-local` in
[native development](LOCAL-SETUP.md) cover the common cases.

## Container integration via compose profiles

One file: `compose.yaml` at the repo root (plus the `compose.usb.yaml`
override for a USB dongle). Six profiles, mutually exclusive. `app` is the
normal runtime; `protected` is the opt-in TLS reference deployment.

| Profile            | Services                                        | Purpose                                                                            |
| ------------------ | ----------------------------------------------- | ---------------------------------------------------------------------------------- |
| `app`              | `wavekit-app`                                   | Normal runtime (`make app-up`), see [Docker runtime](DOCKER-RUNTIME.md)            |
| `dev`              | `sdrpp-server` + `wavekit-api`                  | Integration testing against an SDR++ server                                        |
| `prod-single-host` | `wavekit-full`                                  | Single-container production (e.g. Raspberry Pi)                                    |
| `prod-distributed` | `wavekit-sdrpp-prod` + `wavekit-core-prod`      | Two-host production: dedicated SDR host + core                                     |
| `demod-test`       | `demod-test`                                    | Interactive shell with decoder + audio tooling                                     |
| `protected`        | `wavekit-protected` + `wavekit-protected-caddy` | Opt-in protected mode behind Caddy TLS ([reference](#protected-reference-profile)) |

### Decoder permissions

In `final-core` and `final`, Node launches decoder processes and their shell
pipelines under the `decoder` account (UID and GID 61031). The core services
drop `NET_RAW` and prevent privilege gains on exec. The USB profile still
opens the dongle in the separate SDR host. The relay uses ordinary TCP.

Node stays root so it can read, link and prune recordings from earlier
images. For native per-call WAVs, DSD-FME creates its temporary file and
renames it directly in `wavDir` or `perCallRecordingDir`. Give each decoder
a dedicated recording folder. A compromised decoder can replace or delete
files in that folder, including old calls. Decoders share the same account.

Node grants group write and search access only when it creates a recording
folder, including a scanner probe folder. It passes the folder by descriptor
so parent folders can stay private. Node leaves the owner, group and mode
of existing folders unchanged. On an existing folder or if the grant fails,
Node tries to create a file as UID 61031. If permission is denied, it logs a
warning and runs just that DSD-FME pipeline as root.

To keep the pipeline unprivileged on a Linux bind mount, grant UID 61031
write and search access to the dedicated recording directory on the host.
For example, on a filesystem with POSIX ACLs, run
`setfacl -m u:61031:wx ./decoded_calls` from the Compose directory. Check
that UID 61031 is appropriate on the host first. The mount must support
file creation and renaming. Changing images does not undo permissions you
grant or change the owners of files already recorded.

The [state format rules](DOCKER-RUNTIME.md#when-wavekit-says-a-newer-version-saved-the-state)
still apply across releases.

### dev profile

The Makefile wraps the common lifecycle:

```bash
make dev-stack         # docker compose --profile dev up --build
make dev-stack-down    # docker compose --profile dev down
make dev-stack-logs    # docker compose --profile dev logs -f
make dev-shell         # docker compose --profile dev exec wavekit-api /bin/bash
make dev-status        # docker compose --profile dev ps + curl /health
```

The dev profile builds `wavekit:dev-sdrpp` (target `final-sdrpp`) and
`wavekit:dev-core` (target `final-core`) locally with `cache_from` pointing
at the GHCR registry cache (see below). Ports exposed on the host: `9000`
(API), `8080` (audio TCP), `8081` (live audio HTTP),
`8082` (digital-voice audio HTTP), `4713` (RTL-TCP relay), `5259` (SDR++
binary protocol).

### prod profiles

Both prod profiles pull pre-built images from GHCR rather than building
locally:

```bash
docker compose --profile prod-single-host up -d
docker compose --profile prod-distributed up -d
```

`prod-single-host` runs the `final` image with SDR++ + API in one container.
`prod-distributed` runs `final-sdrpp` and `final-core` as separate services
on the same compose network, with `wavekit-core-prod` connecting to
`tcp://wavekit-sdrpp-prod:5259`.

### demod-test profile

See "Demod test environment" below.

## Build pipeline

`make docker-build` invokes `docker buildx bake --file docker/bake.hcl
default`. The `default` group builds three images:

- `final` — full image. SDR++ + every decoder + API. Tag:
  `ghcr.io/coriou/wavekit:latest`.
- `final-core` — every decoder + API, no SDR++. Tag:
  `ghcr.io/coriou/wavekit:latest-core`.
- `final-sdrpp` — SDR++ server only. Tag:
  `ghcr.io/coriou/wavekit:latest-sdrpp`.

CI publishes only on a `v*` tag after the main test suite, native and Wasm
checks, and documentation checks pass. For example, `v1.2.3` builds
`v1.2.3`, `v1.2.3-core` and `v1.2.3-sdrpp`. Only after all three pushes
succeed does CI promote those same manifests by digest to the three
`latest` tags above. The registry updates the tags one at a time. A
release tag never ends in `-core` or `-sdrpp`: CI refuses it, and a published tag is never moved.

A fourth image, `final-demod`, lives in the separate `demod` bake group
and is opt-in via `docker buildx bake --file docker/bake.hcl demod`.

Multi-arch is the default. `bake.hcl`'s `_base` target sets `platforms =
["linux/amd64", "linux/arm64"]`. `linux/arm/v7` is NOT supported. Override
for a single-arch local build:

```bash
docker buildx bake --file docker/bake.hcl default --set "*.platform=linux/amd64"
```

The core images carry three native Rust binaries in `/usr/local/bin`, each
built in its own stage: `wavekit-chan` and `wavekit-iqcap` (`chan-build`)
and `wavekit-iqhub` (`hub-build`), the per-source IQ intake hub used only
when `WAVEKIT_SOURCE_INTAKE=hub` (opt-in; `WAVEKIT_IQHUB_BIN` defaults to
`/usr/local/bin/wavekit-iqhub`, see
[ARCHITECTURE.md](ARCHITECTURE.md)). The `hub-build` stage fails the build
when the binary's `ready` line does not list the `front` sink feature, and
the final image's verification step runs `wavekit-iqhub --version` and
refuses unexpected shared libraries, as it does for the other two. To build
the hub on the host without Docker: `make hub-build`.

The `dsd-fme-build` stage applies
[`dsd-fme-pipe-reads.patch`](../scripts/native-patches/dsd-fme-pipe-reads.patch)
to the pinned decoder. WaveKit's digital voice input pipe reads up to 128
complete samples already queued. It never waits for a group to fill. See
[the comparison with the unpatched decoder](PERFORMANCE.md#digital-voice-pipe-reads).

`make docker-push` invokes `docker/push.sh`, which calls bake with
`--push` and `CACHE_FROM_ONLY=false` (so cache layers are written, not
just read). GHCR is the only push target. The owner defaults to `coriou`
and is overridable via `WAVEKIT_GH_OWNER`. Push requires `docker login
ghcr.io` first.

`make docker-init` bootstraps the buildx builder and the wavekit Docker
network/volume. Idempotent; run once after cloning.

## GHCR registry cache

Every Dockerfile stage has a corresponding cache ref under
`ghcr.io/coriou/wavekit:cache-<stage>`. The full list is in
`docker/bake.hcl`. Highlights:

- `cache-base-build`, `cache-runtime-base` — toolchain commons.
- `cache-<decoder>-build` — one ref per decoder (`readsb-build`,
  `dsd-fme-build`, `ais-catcher-build`, etc.).
- `cache-node-build`, `cache-final-base`, `cache-final`, `cache-final-core`,
  `cache-final-sdrpp`, `cache-final-demod`.

Cache behaviour:

- **Local `make docker-build`**: `cache-from` only. Hits pull from GHCR
  (anonymous reads work on public images — no `docker login` required).
  Misses fall through to local layer cache, then to a clean rebuild. No
  cache is written.
- Pull requests build only `ci-core` for both architectures and read the cache.
- Pushes to `main` skip the Docker job.
- Release tags read the cache and write intermediate layers to GHCR with
  `cache-to,mode=max` for the three default targets.

Cold-cache first builds without any GHCR data take 20-30 min. Warm builds
after the cache is populated take 2-5 min. A second consecutive
`make docker-build` with no source changes completes in under 30 seconds —
every step `CACHED`.

## Scoring a candidate image's scanner

`make truth` scores the scanner of any checkout against labelled transmissions
(the [truth scorecard](engineering/scanner-rules.md#truth-scorecard)): check out the
commit an image is built from with `git worktree add`, then run
`make truth TREE=<checkout> TRUTH=<labels dir>` from this checkout. It fails
(make exits 2) when the scanner keeps more paging, DMR or noise as voice, misses
more voice or identifies less than the checked-in limits allow, and also when a
named exception in the limits no longer occurs (the scanner got better: remove
the exception). Run `node output/bench/truth-scorecard.mjs` after it for the
scorecard's own codes: 1 worse than the limits, 2 bad arguments or labels. `TRUTH=synthetic` (the
default) runs the built-in scenes only and needs no captures. It runs on the
host with Node, not in a container.

## Demod test environment

`make demod-test` launches an interactive shell in the `final-demod` image:

```bash
make demod-test
# == docker compose --profile demod-test run --rm demod-test
```

The image is built from target `final-demod` and contains: `dsd-fme`,
`multimon-ng`, `csdr`, `rtl_test`/`rtl_fm`/`rtl_sdr`/`rtl_tcp` (Debian
package), `sox`, `ffmpeg`, plus Python tooling (`numpy`, `scipy`,
`matplotlib`) for offline sample inspection. No s6, no API — this is
interactive utility tooling, not a supervised service.

Volume mounts:

- `./debug_audio` → `/data/debug_audio` — sample fixtures and recorded
  audio.
- `./scripts` → `/scripts` — host-side decoder test scripts.
- `./output` → `/output` — decoder output destination.

Working directory inside the container is `/workspace`.

## First-run log noise is expected

When a source is not reachable yet (for example the `final` image, where
`wavekit-api` can start before `sdrpp-server` binds 5259, or a Pi still
booting), the core prints a few `SourceConnectionError` lines. This is
intentional, not a regression.

`wavekit-api` has no s6-overlay dependency on `sdrpp-server`. `SourceManager`'s
exponential backoff is now the single authoritative source-availability
mechanism, matching the contract already used for transient SDR
disconnects mid-run. Reconnect lines in the first ~10 seconds post-boot
are normal and should not trigger alerts.

If a log dashboard alerts on `SourceConnectionError`, raise the
threshold to ignore the first 10 seconds after `wavekit-api` start.

The LoRa/Meshtastic wrapper also writes one `WAVEKIT_STATS {...}` line to
stderr every 10 seconds and at exit. The core reads it as the decoder's
frame counters (`GET /api/decoders/summary`), so it shows in the raw
decoder log too; it is not an error.

## Container logs

Docker's default log driver, `json-file`, keeps every line a container writes,
without limit, unless the daemon sets one. A receiver that runs for months fills
the disk that way. Every service in the shipped compose files (`compose.yaml`,
`compose.usb.yaml`, `packages/sdr-host/docker-compose.yml`) therefore rotates its
logs: the `local` driver (compressed) with 3 files of 10 MB, at most 30 MB per
container. `docker logs` and `docker compose logs` read it as before.

```yaml
services:
  wavekit-app:
    logging:
      driver: local # or json-file with the same options
      options:
        max-size: "10m"
        max-file: "3"
```

Containers started with `docker run` need the same flags:

```bash
docker run --log-driver local --log-opt max-size=10m --log-opt max-file=3 ...
```

To make it the default for every container on the host, set it in
`/etc/docker/daemon.json` and restart the Docker daemon (it applies to containers
created afterwards):

```json
{ "log-driver": "local", "log-opts": { "max-size": "10m", "max-file": "3" } }
```

At the default `logging.level: info` the core logs state changes (start, stop,
connect, retune) and one `Decoder outputs in the last minute` line with counts per
decoder; each decoded message is logged only at `debug`. Repeated warnings, such
as a decoder line that does not parse, appear at most once a minute with a
`suppressed` count ([PERFORMANCE.md](PERFORMANCE.md), rule 9).

## Troubleshooting

### After a crash or power cut

A lock from a dead process in the same container is reclaimed at once. After a
container kill, the new core waits about 30–40 seconds in total, observing access,
band-plan and operator-data lock heartbeats together before reclaiming them.
Holders refresh every 10 seconds; a heartbeat observed unchanged for 30 seconds on a monotonic clock expires, even if its PID
is still alive in the same container. A lock whose heartbeat stays fresh
(another live core using the same state) is never taken. A recent heartbeat from
an owner with a matching local PID and start time fails immediately; an old
wall-clock timestamp selects observation and can wait up to 40 seconds. Wall
clock age alone never proves expiry. Startup failures show the public error code,
such as `ACCESS_STORAGE_FOREIGN_OWNER`, `ACCESS_STORAGE_BUSY`, or
`OPERATOR_DATA_UNAVAILABLE/lock-held` (including the safe operator-data reason).
Band-plan storage failures instead warn and fall back to built-in plans; they do
not stop startup.

### Port conflicts

The `app` profile binds `127.0.0.1` ports 9000, 8080, 8081, 8082 and 4713;
the dev profile binds 5259, 9000, 8080, 8081, 8082 and 4713. If any is
in use (`lsof -nP -iTCP:9000 -sTCP:LISTEN`), free it or edit
`compose.yaml`'s port mapping.

### buildx builder missing

`docker buildx bake` requires a docker-container driver builder. The
first-time setup:

```bash
make docker-init
```

Symptom of skipping this: `ERROR: failed to solve: failed to read
dockerfile: ... unsupported feature: cache export`. Run `make docker-init`,
then retry.

### Compose silently ignores cache_from

Docker Desktop versions older than 4.30 (or `docker-compose` CLI older
than v2.27) silently ignore typed `cache_from: type=registry,ref=...`
entries in `compose.yaml`. The build still succeeds but cold builds are
slow because no registry cache is read. Upgrade Docker Desktop, or use
`docker buildx bake` directly (which honours the cache regardless of
compose version).

### Cold cache pulls are slow

If GHCR pulls dominate cold build wall time, opt out of cache-from with
the `CACHE_FROM_ONLY` variable:

```bash
docker buildx bake --file docker/bake.hcl default --set "*.cache-from="
```

This is a fallback, not a recommendation — the registry cache normally
saves more time than it costs.

### Pi-side sdr-host has a separate compose

`packages/sdr-host/docker-compose.yml` deploys to the Raspberry Pi hosting
the SDR dongle. It is NOT part of the root `compose.yaml` and uses its own
`Dockerfile` plus the `make sdr-host-*` Makefile targets. See
[SDR host setup](SDR-HOST-SETUP.md) and the
[fresh-card Pi guide](../packages/sdr-host/README.md).

## Refreshing image and CI pins

Both Dockerfiles use Docker Hub image **index** digests. To update a base,
run `docker buildx imagetools inspect debian:bookworm-slim` (or the chosen
Node or Rust tag). Check for both `linux/amd64` and `linux/arm64` and copy
the top-level `Digest` after `@` in the matching image arguments. Keep
the two Dockerfiles in sync. The Dockerfile frontend uses the same procedure
with `docker/dockerfile:1.7`.

For s6-overlay choose a [publisher release](https://github.com/just-containers/s6-overlay/releases).
Update the version and the SHA-256 values in [the shared installer](../docker/scripts/install-s6.sh)
from its `s6-overlay-{noarch,x86_64,aarch64}.tar.xz.sha256` assets. The
build checks both downloads before extracting either. Native sources use
Git commit IDs. Package repositories still supply distribution updates.

For each action in the two [CI workflows](../.github/workflows/), open
the desired release in its upstream repository and copy the full commit
SHA for that tag into `uses`. Keep the version comment alongside it.
Run `pnpm exec vitest run tests/unit/docker/build-inputs.test.ts`.

## Service architecture

Brief; full deep-dive in `docs/ARCHITECTURE.md`. Inside every `final` /
`final-core` / `final-sdrpp` image, `/init` (s6-overlay) is PID 1 and
supervises:

- `wavekit-init` (oneshot) — system setup.
- `wavekit-api` (longrun) — the Node app. Depends on `wavekit-init`.
- `sdrpp-server` (longrun, `final` only) — SDR++ in server mode on 5259.
  Depends on `wavekit-init`.

The `final-core` image does NOT contain `sdrpp-server`. Verification:

```bash
docker run --rm wavekit:dev-core find /etc/s6-overlay -iname '*sdrpp*'
# expected: (empty)
docker run --rm wavekit:dev-core ls /etc/s6-overlay/s6-rc.d/wavekit-api/dependencies.d/
# expected: wavekit-init
```

The `final` image contains exactly one `sdrpp-server`:

```bash
docker run --rm wavekit:dev find /etc/s6-overlay -name 'sdrpp-server' -type d
# expected: /etc/s6-overlay/s6-rc.d/sdrpp-server
```

## Environment variables

Common runtime env vars consumed by the wavekit-api container:

| Variable                       | Default | Purpose                                             |
| ------------------------------ | ------- | --------------------------------------------------- |
| `WAVEKIT_LOG_LEVEL`            | info    | debug / info / warn / error                         |
| `WAVEKIT_SOURCES_0_HOST`       | -       | First SDR source hostname                           |
| `WAVEKIT_SOURCES_0_PORT`       | -       | First SDR source port                               |
| `WAVEKIT_TUNER_RELAY__ENABLED` | false   | Expose RTL-TCP relay                                |
| `NODE_ENV`                     | -       | `development` or `production`                       |
| `WAVEKIT_REGION`               | guessed | Band plan region (EU, US, CA, AU, NZ, JP, CN)       |
| `WAVEKIT_STATE_DIR`            | data    | Runtime state directory (`/app/data` in compose)    |
| `WAVEKIT_ACTIVITY__ENABLED`    | true    | Persistent activity store (Node 24 and SQLite FTS5) |

YAML config under `config/` is the canonical source of truth; env vars
override per-key via the `WAVEKIT_` prefix with `__` as nested separator
(`WAVEKIT_API__PORT`); array entries take an index,
`WAVEKIT_SOURCES__0__HOST` or the older `WAVEKIT_SOURCES_0_HOST`. See
[Docker runtime](DOCKER-RUNTIME.md#connect-to-the-pi).

### State volume

`config/` is mounted read-only. Runtime state that core writes itself (API
band overrides from `PUT /api/decoders/:id/band`, file
`decoder-band-overrides.json`) lives in `WAVEKIT_STATE_DIR`; the `app` and
`dev` profiles mount `./data:/app/data` and set `WAVEKIT_STATE_DIR=/app/data`
so overrides survive a container restart (`data/` is git-ignored). If the
directory is missing or not writable (read-only mount, permissions), core keeps
running: overrides apply in memory only, a warning is logged and
`GET /api/decoders/:id/band` reports `persisted: false`. The same
directory holds `activity/activity.db` (activity is on by default;
`activity.enabled: false` turns it off). Opening the store needs Node 24
with SQLite FTS5; a failed open leaves the API up and the activity routes
answer 503. Inside a container without `TZ` or a locale, the region guess falls
back to `EU`; set `WAVEKIT_REGION` (or `region:` in YAML) elsewhere. Before
starting an older image on this directory, follow
[Rolling back across versions](engineering/scanner-rules.md#rolling-back-across-versions).

## Health checks

The `wavekit-api` HTTP health endpoint is `/health`. Compose healthchecks
probe it inside the container on port 9000, the same port the host maps.

```bash
curl http://localhost:9000/health
# {"status":"ok","timestamp":"..."}
```

`/health` and `/health/ready` leave out decoders a scanner sweep holds suspended
(`tuner-scanning`), so a sweep never fails a probe. A hold that outlived its sweep
(still there 30 seconds after the job ended) does not fail them either: it shows
only in the `reasons` of [`GET /api/status`](API.md#get-apistatus), as
`sweep-hold-without-job`, which reads `degraded`.

A protected core that lost its private access directory answers `/health` with
503 and `reason` `access_authority_lost` while it closes, then exits with code 1. s6
starts it again inside the container about 5 seconds later, with no Docker restart: a
recording in progress ends (an IQ capture in progress is lost), decoder output stops for those seconds, and tuning and a
running sweep come back as after any restart. If another core still owns the directory
the restart is refused and retried at a limited rate, without touching the tuner:
[what happens and why](SECURITY.md#when-a-core-loses-its-private-directory).

`sdrpp-server` does not expose HTTP. Its healthcheck probes TCP 5259
directly via `bash -c '</dev/tcp/localhost/5259'`.

## Protected runtime deployment

Protected runtime mounting is opt-in; [the API reference](API.md#protected-runtime-opt-in)
shows the exact public configuration. The runtime opens HTTP API/analog/digital
listeners only on explicitly configured loopback addresses. It provides no TLS
listener. `exposure: tls-termination` asserts that a trusted TLS terminator shares
the backend network namespace; the terminator must preserve the configured public
Host authority. Forwarded headers do not select trusted scheme or listener role.
Do not widen backend bindings to make a separate proxy container reach them.
External browser/API/audio origins must share one hostname and HTTPS scheme,
with distinct origins for the three listeners.

Private state uses `WAVEKIT_ACCESS_PRIVATE_DIRECTORY`, an absolute path in a private
volume, separately from public YAML. Provision before starting the core. Runtime
loads existing state and requires its single-host/PID-namespace writer ownership
contract; deployment must ensure no unrelated namespace or process can write that
volume. A missing, corrupt or busy authority fails before listeners open. Protect
the directory and credential files with the existing provisioning permissions;
never put credentials or private paths in browser bootstrap/config payloads.

The credential-free shell probe supports the same explicit nested overrides as
runtime configuration:

```text
WAVEKIT_ACCESS__MODE=protected
WAVEKIT_ACCESS__HEALTH_PROBE__TARGET=http://127.0.0.1:9000
WAVEKIT_ACCESS__HEALTH_PROBE__HOST=receiver.example:9443
```

The target is the actual loopback HTTP backend origin (IPv4 or bracketed IPv6),
with no path, query, userinfo or fragment. For backend port 80, use the bare
canonical origin
(`http://127.0.0.1` or `http://[::1]`); runtime rejects an explicit `:80`.
The script appends `/health`, and sends the configured Host header. Runtime validates this Host in its API authority list
alongside the public API authority. Supply these overrides explicitly to the
probe environment even when the rest of the protected configuration comes from
YAML; the shell probe does not read YAML. Missing protected probe overrides and
malformed targets fail without calling curl. Legacy probe arguments remain
unchanged. Each deployment/compose healthcheck must be checked against its actual
backend binding and approved Host rather than assuming a localhost default.

Protected mode disables raw audio TCP and RTL-TCP relay startup. This does not
establish container/network exposure acceptance: inspect published ports, proxy
Host preservation, direct backend reachability and private-volume writer scope
in the real deployment. The opt-in reference profile below publishes three TLS
ports and leaves the raw audio and relay ports unpublished. Its checklist is a
static audit; a running stack is still required before exposure is accepted.

Shutdown seals admissions, closes owned streams, waits for actual startup and
accepted persistence/transport cleanup, then releases private access ownership.
An incomplete protected shutdown retains ownership until process termination;
a referenced ten-second watchdog exits with failure. A timeout is not proof that
filesystem I/O completed. Remembered browser sessions survive successful restart.

Local process and transport tests do not certify TLS, cookie behavior in real
browsers, container isolation, receiver RF operation or CLI/web coexistence.
Trusted shell delivery of the internal bootstrap, credentialed analog/digital
playback, revocation/recovery and the connected spectrum → tune → identify →
inspect → listen milestone require external acceptance before protected mode is
advertised as client-ready.

### Protected mode in Docker without a forwarder

`exposure: local-http` binds every listener to a loopback address inside the
container, which Docker port publishing cannot reach. `exposure:
container-loopback` lets one protected container bind the container's IPv4
interfaces (`0.0.0.0`) while the operator publishes each port to the host's
`127.0.0.1` only. It is never inferred; you select it explicitly. Run one
container and publish the API and both audio ports on the same port numbers:

```bash
docker run ... \
  -p 127.0.0.1:9000:9000 \
  -p 127.0.0.1:8081:8081 \
  -p 127.0.0.1:8082:8082 \
  wavekit:local-core
```

```yaml
api:
  host: "0.0.0.0"
  port: 9000
liveDemod: { httpPort: 8081 }
digitalVoice: { httpPort: 8082 }
access:
  mode: protected
  listenerScheme: http
  exposure: container-loopback
  allowedAuthorities: ["127.0.0.1:9000"]
  allowedOrigins: ["http://127.0.0.1:9000"]
  audio:
    analog:
      allowedAuthorities: ["127.0.0.1:8081"]
      bindHost: "0.0.0.0"
    digital:
      allowedAuthorities: ["127.0.0.1:8082"]
      bindHost: "0.0.0.0"
  publicOrigins:
    api: "http://127.0.0.1:9000"
    analogAudio: "http://127.0.0.1:8081"
    digitalAudio: "http://127.0.0.1:8082"
  healthProbe:
    target: "http://127.0.0.1:9000"
    host: "127.0.0.1:9000"
```

Validation rules: `listenerScheme` must be `http`; `api.host` and both audio
`bindHost` values must be exactly `0.0.0.0` (`::`, interface addresses,
hostnames and mixed values are rejected); every public and allowed origin is
`http` on one hostname, `127.0.0.1` or `localhost` (`[::1]` is rejected); the
three origins are distinct and their ports equal the in-container listener
ports; the health probe target is exactly `http://127.0.0.1:<api.port>` and
its Host uses the public API hostname. Anything else fails at startup with
`ACCESS_CONFIG_INVALID` before a listener opens. Under `local-http` and
`tls-termination`, `0.0.0.0` stays rejected. Raw audio TCP and the RTL-TCP
relay stay disabled, as in every protected mode.

A same-host proxy, such as the Vite preview of the web app, may front a
different published host port as long as it forwards to the listener port and
preserves the `Host` header the core expects.

What the core checks: its own bind address and each request's Host, Origin,
cookies and credentials. Browsers (including DNS-rebinding pages) send the
page's own authority as Host, and only the configured loopback authorities are
accepted. Each listener checks its own allowlist, so a client sends the API's
authority to the API and `/ws`, and the audio listener's own authority to that
listener: under `container-loopback` a loopback spelling of another listener's
authority is refused with 403 `HOST_FORBIDDEN`. A client without credentials gets only the public exceptions
(health, bootstrap metadata, validated CORS preflights and pairing-code
redemption); every other route, WebSocket and audio stream needs a paired
session cookie, the machine bearer credential or a short-lived audio token.

What the core cannot verify: the host-side publish address, other members of
the container network, or whether a connection came through port publishing
or straight over the container network. Peer addresses are not a trust signal
in this mode. Another container on the same network can forge Host and Origin,
like any local process can under `local-http`, and is still limited to the
public exceptions.

What you must guarantee:

- Publish every listener port to `127.0.0.1` only. Publishing to `0.0.0.0`
  sends plaintext session cookies over the LAN; use `tls-termination` for LAN
  access.
- Keep untrusted containers off the core's network: a dedicated user-defined
  network, or the default bridge with no other workloads.
- Run no untrusted web service on the same loopback hostname in the same
  browser profile. The session cookie is host-only and browsers do not isolate
  cookies by port, so a service on any other port of that hostname can read and
  overwrite the session cookie and act as the paired user. This is inherited
  from `local-http`; use `tls-termination` with a dedicated hostname to avoid
  it.

At startup the core logs a warning that its listeners accept connections on
every container interface and that the ports must be published to
`127.0.0.1` only.

### Protected reference profile

Opt-in Compose profile `protected`. It is separate from the dev and prod
profiles above: `docker compose --profile protected` starts only this pair.
Static files are [compose.yaml](../compose.yaml) (`wavekit-protected` and
`wavekit-protected-caddy`), [docker/caddy/Caddyfile](../docker/caddy/Caddyfile),
[docker/caddy/export-trust.sh](../docker/caddy/export-trust.sh) and
[docker/caddy/protected-runtime.yaml](../docker/caddy/protected-runtime.yaml).

```bash
docker compose -f compose.yaml --profile protected config
```

That command parses the profile. It does not build, pull or start containers.

`WAVEKIT_PUBLIC_HOST` is one DNS hostname, with no scheme and no port. The
default is `receiver.example`. Compose substitutes it into the access
environment, the Caddyfile and the container hosts entry. The runtime file
holds the same public mapping as the
[API opt-in example](API.md#protected-runtime-opt-in), with
`listenerScheme: https` and `exposure: tls-termination`. Its host arrays are
the slots those environment overrides update; leave the arrays in place when
you change the hostname.

| Public origin                           | Published TLS | Loopback upstream |
| --------------------------------------- | ------------- | ----------------- |
| API and WebSocket `https://<host>:9443` | `9443`        | `127.0.0.1:9000`  |
| Analog audio `https://<host>:9444`      | `9444`        | `127.0.0.1:8081`  |
| Digital audio `https://<host>:9445`     | `9445`        | `127.0.0.1:8082`  |

Caddy uses `network_mode: service:wavekit-protected`, so the three TLS ports
are published on `wavekit-protected`. Caddy binds `0.0.0.0` in that namespace,
terminates TLS with its local CA (`tls internal`) and proxies each site to the
loopback upstream. Each site sets `Host` from the incoming host and port
(`{http.request.hostport}`). WebSocket upgrades pass through `reverse_proxy`.
The core image is the existing `final-core` build (`WAVEKIT_APP_IMAGE`,
default `wavekit:local-core`). The sidecar image is `caddy:2`.

A web app can run on its own port of the same hostname. The Caddyfile has
a commented `https://<host>:9446` site that serves a built web app as static
files, and `protected-runtime.yaml` has the matching commented
`https://receiver.example:9446` entry under `access.allowedOrigins`. To use it,
uncomment both, publish `9446` on `wavekit-protected` and mount the built app
at the site's root. The web app calls the API origin (`9443`) directly with
credentials, so the site needs no proxy to the API. The scheme and hostname must
match the API origin: the session cookie is host-only and `SameSite=Strict`, so
another hostname or site is unsupported, and the configuration check refuses
it. The pairing flow and the CORS rules are in
[API.md](API.md#browser-pairing-for-a-web-origin).

Behind this proxy, per-address limits collapse to one shared loopback bucket.
Caddy dials `127.0.0.1` in the shared network namespace, and the core ignores
forwarded headers, so every LAN client shares that bucket.

The core healthcheck runs the image copy of `docker/scripts/healthcheck.sh`
(`/etc/s6-overlay/scripts/healthcheck.sh`) with the probe environment from
this section. For the default host that is:

```text
WAVEKIT_ACCESS__MODE=protected
WAVEKIT_ACCESS__HEALTH_PROBE__TARGET=http://127.0.0.1:9000
WAVEKIT_ACCESS__HEALTH_PROBE__HOST=receiver.example:9443
```

`WAVEKIT_ACCESS__HEALTH_PROBE__HOST` follows `WAVEKIT_PUBLIC_HOST` and port
`9443`. The probe target stays the loopback API origin.

The reference configures no receiver and no decoders. The API binds
`127.0.0.1:9000` at startup. Analog HTTP binds `127.0.0.1:8081` when live
demod is enabled and a source is configured. Digital HTTP binds
`127.0.0.1:8082` when a dsd-fme decoder streams voice. The TLS sites are
published either way. Protected mode does not start raw audio TCP (configured
port `8080`) or the RTL-TCP relay, and neither port is published.

Private access state is the named volume `wavekit-protected-access`, mounted
only on `wavekit-protected` at `/var/lib/wavekit/access`
(`WAVEKIT_ACCESS_PRIVATE_DIRECTORY`). Caddy does not mount it. The Caddy data
volume `wavekit-protected-caddy` is mounted only on the sidecar, writable, at
`/data`. Treat that volume as CA key material: Caddy's local CA keeps
`root.key` and `intermediate.key` there beside `root.crt`. The core does not
mount it, and no private key is placed on a core-visible path.

The sidecar entrypoint `docker/caddy/export-trust.sh` runs Caddy and copies
only `root.crt` into the named volume `wavekit-protected-trust` (sidecar path
`/trust/root.crt`). The core mounts that volume read-only at `/caddy-trust`.
Runtime state (`WAVEKIT_STATE_DIR`) uses `wavekit-protected-state`, mounted at
`/app/data`.

Provision the private volume while the core is stopped, before the first
start. The one-off replaces the image entrypoint so s6 does not start, and
`--no-deps` leaves Caddy stopped. `chmod 700` matches the provisioning
permission check on a fresh volume mount:

```bash
docker compose -f compose.yaml --profile protected run --rm --no-deps \
  --entrypoint sh wavekit-protected -c \
  'chmod 700 /var/lib/wavekit/access && exec node /app/dist/access-command.js setup --private-directory /var/lib/wavekit/access --ownership single-host-pid-namespace --api-origin "https://${WAVEKIT_PUBLIC_HOST}:9443" --allow-origin "https://${WAVEKIT_PUBLIC_HOST}:9443" --external-audio-origin "https://${WAVEKIT_PUBLIC_HOST}:9444" --external-audio-origin "https://${WAVEKIT_PUBLIC_HOST}:9445"'
```

Setup prints a public access plan. It does not print the machine credential.
Run setup again only while the core is stopped.

Start the profile:

```bash
docker compose -f compose.yaml --profile protected up -d
```

Recreate the core and the sidecar together after replacing the core
container, so Caddy stays attached to the core network namespace.

After the sidecar has created the local CA, read the public root from the
trust volume. That file is the certificate only:

```bash
docker compose -f compose.yaml --profile protected exec wavekit-protected \
  cat /caddy-trust/root.crt > wavekit-caddy-root.crt
```

Install that file as a trusted root on each LAN client. macOS system
keychain:

```bash
sudo security add-trusted-cert -d -r trustRoot \
  -k /Library/Keychains/System.keychain wavekit-caddy-root.crt
```

Debian and Ubuntu: copy it to
`/usr/local/share/ca-certificates/wavekit-caddy-root.crt` and run
`sudo update-ca-certificates`. Windows: import it into Trusted Root
Certification Authorities. Firefox uses its own store and needs a separate
import. Point client DNS, or the client hosts file, at the Docker host for
`WAVEKIT_PUBLIC_HOST`. The container hosts entry maps that name to
`127.0.0.1` so in-container pairing reaches Caddy. LAN clients use the Docker
host's address, not the container loopback.

The browser shell's canonical API origin is `https://<host>:9443`. It takes
WebSocket and audio origins from `GET /api/access/bootstrap` on that origin.

Issue a pairing code while the core is running and `/caddy-trust/root.crt`
exists. If it is missing, check `docker compose logs wavekit-protected-caddy`;
the sidecar logs when it publishes the file or cannot write it. The code is
one-time, for the browser shell, and is not a reusable API credential. The
machine credential stays in the private volume; these commands pass it to the
API and do not print it:

```bash
docker compose -f compose.yaml --profile protected exec \
  -e NODE_EXTRA_CA_CERTS=/caddy-trust/root.crt \
  wavekit-protected \
  sh -c 'exec node /app/dist/access-command.js pair --private-directory /var/lib/wavekit/access --api-origin "https://${WAVEKIT_PUBLIC_HOST}:9443"'
```

The same exec and CA file list, revoke, or revoke every remembered browser.
`revoke-all` requires `--yes`:

```bash
docker compose -f compose.yaml --profile protected exec \
  -e NODE_EXTRA_CA_CERTS=/caddy-trust/root.crt \
  wavekit-protected \
  sh -c 'exec node /app/dist/access-command.js devices list --private-directory /var/lib/wavekit/access --api-origin "https://${WAVEKIT_PUBLIC_HOST}:9443"'

docker compose -f compose.yaml --profile protected exec \
  -e NODE_EXTRA_CA_CERTS=/caddy-trust/root.crt \
  wavekit-protected \
  sh -c 'exec node /app/dist/access-command.js devices revoke DEVICE_ID --private-directory /var/lib/wavekit/access --api-origin "https://${WAVEKIT_PUBLIC_HOST}:9443"'

docker compose -f compose.yaml --profile protected exec \
  -e NODE_EXTRA_CA_CERTS=/caddy-trust/root.crt \
  wavekit-protected \
  sh -c 'exec node /app/dist/access-command.js devices revoke-all --yes --private-directory /var/lib/wavekit/access --api-origin "https://${WAVEKIT_PUBLIC_HOST}:9443"'
```

#### Give an agent the machine credential

Give an agent the machine credential without a shell in the core container.
`machine-token` reads it from the private volume (the core may be running) and
writes a new `0600` file into a host directory mounted for it; it never prints
the credential. The directory must not be writable by group or others:

```bash
mkdir -m 700 agent-secrets
docker compose -f compose.yaml --profile protected run --rm --no-deps \
  -v "$PWD/agent-secrets:/agent" \
  --entrypoint sh wavekit-protected -c \
  'exec node /app/dist/access-command.js machine-token --private-directory /var/lib/wavekit/access --out /agent/machine-token'
sudo chown "$(id -u):$(id -g)" agent-secrets/machine-token
```

The file belongs to the container user (root in the published image) until the
`chown`, which keeps mode `0600`. An existing file is refused. The agent reads
the host file; it needs no `docker exec`. The credential lives in
`wavekit-protected-access`, so it survives `docker compose down`, a new image
and a recreated container. `docker compose down -v` deletes that volume and the
credential with it; a new setup creates a different one. See
[Get a machine token](AGENTS-API.md#get-a-machine-token) for how a client uses
the file, including the private header file that keeps the token off a `curl`
command line.

#### Rotate the machine credential

Rotating is how the credential is revoked: there is one, and the new one
replaces every copy. Rotate while the core is stopped, with the same one-off
shape as setup. By default, rotation removes remembered browser sessions and
the command says they were removed. `--keep-sessions` keeps them; the command
then says they were kept and to review `devices list` after the core is started
again. Restart the core before using the new credential.

```bash
docker compose -f compose.yaml --profile protected stop wavekit-protected

docker compose -f compose.yaml --profile protected run --rm --no-deps \
  --entrypoint sh wavekit-protected -c \
  'exec node /app/dist/access-command.js rotate-credential --private-directory /var/lib/wavekit/access'

# Or, to keep browsers paired:
docker compose -f compose.yaml --profile protected run --rm --no-deps \
  --entrypoint sh wavekit-protected -c \
  'exec node /app/dist/access-command.js rotate-credential --private-directory /var/lib/wavekit/access --keep-sessions'
```

A running core refuses this with `ACCESS_STORAGE_FOREIGN_OWNER` after up to 40
seconds, and the old credential stays valid: the one-off is in another PID
namespace, so it watches the core's lock instead of probing its PID. The same
wait lets it take over the lock of a core that was killed. Then replace the
agent's file before starting the core, so the agent's next retry finds it. The
`chown` above makes the file yours, so `--replace` refuses it from the
container; delete it and export again:

```bash
rm agent-secrets/machine-token
docker compose -f compose.yaml --profile protected run --rm --no-deps \
  -v "$PWD/agent-secrets:/agent" \
  --entrypoint sh wavekit-protected -c \
  'exec node /app/dist/access-command.js machine-token --private-directory /var/lib/wavekit/access --out /agent/machine-token'
sudo chown "$(id -u):$(id -g)" agent-secrets/machine-token

docker compose -f compose.yaml --profile protected up -d
```

An agent sees connection failures from the stop to the start. After the start
the old token gets 401 `AUTH_REQUIRED`. See
[Automation and agents](API.md#automation-and-agents).

If the core refuses to start with `ACCESS_STORAGE_CREDENTIAL_MISMATCH`, the stored
credential is not the one the last rotation recorded: a rotation was interrupted,
or a stalled core's last write landed after it. The old token stays refused. Run
the first rotation command above again, then export the token and start the core.
`--keep-sessions` is refused in this state and changes nothing, so every browser
pairs again. See [Protected runtime](API.md#protected-runtime-opt-in).

After restoring the private volume from a backup, rotate before starting the core,
and never delete `credential-fence.json`. An `ACCESS_STORAGE_UNSAFE` refusal has its
repair in the same place: [Backups and the fence](SECURITY.md#backups-and-the-fence).

#### Exposure audit

Exposure audit checklist for this profile. The static items are visible in
`docker compose -f compose.yaml --profile protected config` and the files
linked above. Live reachability stays with deployment acceptance.

1. Published ports on `wavekit-protected` are `9443`, `9444` and `9445`.
   Container ports `8080` (raw audio TCP), `9000`, `8081`, `8082`, relay
   `1234` and `4713`, and SDR++ `5259` are not published. The sidecar
   publishes no ports of its own.
2. Direct backend. `WAVEKIT_API__HOST` and both audio `bindHost` values are
   `127.0.0.1`. The backend ports are unpublished, so the Docker host cannot
   open them. The loopback bind keeps other compose services from opening
   them too. Caddy dials them on loopback inside the shared network namespace.
3. Host preservation. Each Caddy site contains
   `header_up Host {http.request.hostport}` and `tls internal`. The Caddyfile
   has no `trusted_proxies` entry. Forwarded headers do not select the scheme
   or the listener role. Per-address limits are one shared loopback bucket,
   because every client is seen as `127.0.0.1`.
   This profile does not add a trusted-proxy address source.
4. Private-volume writers. `wavekit-protected-access` is mounted only by
   `wavekit-protected`, at the absolute `WAVEKIT_ACCESS_PRIVATE_DIRECTORY`.
   The sidecar does not mount it. Setup is a one-off of that same service
   while the core is stopped. Keep the volume off host bind mounts and off
   any other service.
5. CA key material. `wavekit-protected-caddy` is mounted only by the sidecar
   at `/data`. The core mounts `wavekit-protected-trust` read-only at
   `/caddy-trust`, which receives `root.crt` and no private key.
