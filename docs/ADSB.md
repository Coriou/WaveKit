# ADS-B Aircraft Tracking

WaveKit includes a comprehensive ADS-B (Automatic Dependent Surveillance–Broadcast) aircraft tracking system that receives, decodes, aggregates, and enriches aircraft data in real-time.

## Overview

ADS-B is a surveillance technology where aircraft automatically broadcast their GPS position, altitude, speed, and identity on **1090 MHz**. WaveKit decodes these signals using **readsb** and presents enriched aircraft data on the web app's Map, and through the REST API, WebSocket and the CLI dashboard.

> **Note**: ADS-B tracking is just one of WaveKit's many decoder capabilities. See the main README for the full list of supported protocols (AIS, ACARS, DMR, P25, APRS, etc.).

## Architecture

```
1090 MHz RF Signal (RTL-SDR @ 2.4 Msps)
        │
        ▼
   ┌─────────┐
   │ readsb  │  ← Decodes Mode S / ADS-B messages
   └────┬────┘
        │ JSON output (per-message)
        ▼
   ┌─────────────────┐
   │ AircraftTracker │  ← Aggregates messages into complete aircraft state
   └────────┬────────┘
            │
            ▼
   ┌────────────────────────┐
   │ AircraftEnrichmentSvc  │  ← Registration, type, airline, route, photo (local db + free APIs)
   └────────────────────────┘
            │
            ▼
     REST API + WebSocket → web app Map, CLI dashboard
```

## Why Different Rows Show Different Data

Whether on the web app's Map or in the CLI dashboard, you'll notice that **not all aircraft rows contain the same fields**. This is normal and expected:

### ADS-B Message Types

Aircraft don't broadcast all data in every message. ADS-B uses multiple message types:

| Message Type | Contains                                      |
| ------------ | --------------------------------------------- |
| DF17/18 (0)  | Aircraft identification (callsign)            |
| DF17/18 (1)  | Surface position (when on ground)             |
| DF17/18 (2)  | Airborne position (lat/lon + altitude)        |
| DF17/18 (3)  | Airborne velocity (speed, heading, vert rate) |
| DF17/18 (4)  | Aircraft status (squawk, emergency codes)     |
| DF4/5/20/21  | Altitude only (Mode S surveillance reply)     |

A single aircraft may send **different message types** at different intervals:

- **Position**: Every 0.5 seconds (when maneuvering) to 2 seconds (cruise)
- **Velocity**: Every 1-2 seconds
- **Identity**: Every 5-10 seconds
- **Status**: When changed or every 5 seconds

### Why Some Fields Are Missing

| Observation                      | Explanation                                          |
| -------------------------------- | ---------------------------------------------------- |
| No registration (yellow)         | Lookup pending or aircraft not in any database       |
| No callsign (white)              | Aircraft hasn't broadcast DF17/18 identification yet |
| No type code (magenta)           | No database knows this aircraft's type               |
| No speed                         | No velocity message received recently                |
| No position                      | No position message received recently                |
| No squawk                        | Aircraft hasn't broadcast status message yet         |
| No 📷 camera icon                | No photo of this aircraft on Planespotters or adsbdb |
| Different altitudes at same time | Different aircraft, or different altitude sources    |

### Data Accumulation

The AircraftTracker **accumulates data over time**. A newly-seen aircraft will initially show minimal data, then fill in as more message types are received. After 10-30 seconds, most fields should be populated (if the aircraft broadcasts them).

## CLI dashboard format

The [CLI dashboard](CLI.md) displays aircraft in a compact, information-dense format:

```
16:22:45 adsb   ADS  4B1808 │ D-AMAB │ SWR8YB │ B38M │ FL380 │ 481kt │ 43.51,1.07 │ NE │ 2244 │ 📷
```

### Field Reference

| Position | Example      | Color   | Meaning                               | Source          |
| -------- | ------------ | ------- | ------------------------------------- | --------------- |
| 1        | `16:22:45`   | dim     | Local time of update                  | System          |
| 2        | `adsb`       | blue    | Decoder name                          | Config          |
| 3        | `ADS`        | cyan    | Message type badge                    | -               |
| 4        | `4B1808`     | cyan    | ICAO hex address (Mode S transponder) | ADS-B broadcast |
| 5        | `D-AMAB`     | yellow  | Registration (tail number)            | enrichment      |
| 6        | `SWR8YB`     | white   | Callsign / flight number              | ADS-B broadcast |
| 7        | `B38M`       | magenta | ICAO type code                        | enrichment      |
| 8        | `FL380`      | white   | Flight level (altitude ÷ 100)         | ADS-B broadcast |
| 9        | `↑` or `↓`   | cyan    | Vertical trend (climbing/descending)  | ADS-B broadcast |
| 10       | `481kt`      | white   | Ground speed in knots                 | ADS-B broadcast |
| 11       | `43.51,1.07` | dim     | Position (lat, lon)                   | ADS-B broadcast |
| 12       | `NE`         | dim     | Track direction (compass)             | ADS-B broadcast |
| 13       | `2244`       | dim     | Squawk code                           | ADS-B broadcast |
| 14       | `📷`         | dim     | Photo available (clickable link)      | enrichment      |

### Why No Speed Trend Arrows?

Unlike altitude (which has a vertical rate field ↑/↓), **ADS-B does not broadcast acceleration data**. Speed is a snapshot, not a rate of change. Therefore, we cannot show speed trend arrows—there's no data to derive them from.

| Field    | Has Trend? | Why                                     |
| -------- | ---------- | --------------------------------------- |
| Altitude | ✅ Yes     | `baroRate`/`geomRate` fields (ft/min)   |
| Speed    | ❌ No      | No acceleration field in ADS-B          |
| Track    | (future)   | `trackRate` exists but rarely broadcast |

## Transponder Squawk Codes

Squawk codes are 4-digit **octal** transponder codes (digits 0-7 only). They are assigned by ATC for tracking purposes.

### Standard Squawk Codes

| Code   | Region | Meaning                                            |
| ------ | ------ | -------------------------------------------------- |
| `1200` | USA    | Standard VFR (Visual Flight Rules)                 |
| `1201` | USA    | VFR near TFR (Temporary Flight Restriction)        |
| `1202` | USA    | VFR glider operations                              |
| `1205` | USA    | VFR helicopter                                     |
| `1255` | USA    | Firefighting operations                            |
| `1276` | USA    | ADIZ (Air Defense Identification Zone) penetration |
| `1277` | USA    | Search and rescue                                  |
| `7000` | Europe | Standard VFR                                       |
| `7001` | UK     | VFR aerobatic display                              |
| `7004` | Europe | Aerobatic display                                  |
| `7010` | UK     | IFR below FL100                                    |
| `2000` | ICAO   | Secondary Surveillance Radar (SSR) default         |
| `2200` | USA    | Non-radar environment / cleared above FL600        |

### Emergency Squawk Codes 🚨

These codes indicate serious situations and are highlighted with 🚨 in the CLI:

| Code   | Meaning                            | Pilot Action                    |
| ------ | ---------------------------------- | ------------------------------- |
| `7500` | **Hijack / Unlawful Interference** | Aircraft under unlawful control |
| `7600` | **Radio Failure (NORDO)**          | Cannot communicate via radio    |
| `7700` | **General Emergency (Mayday)**     | Life-threatening emergency      |

> **Memory trick**: "75 = taken alive, 76 = radio fix, 77 = going to heaven"

### Discrete Codes

Most 4-digit codes (e.g., `2244`, `4521`, `6702`) are **discrete codes** assigned by ATC to individual flights for radar identification. They have no special meaning.

## Flight Levels Explained

Above the **transition altitude** (typically 18,000 ft in the US, varies by country), altitude is expressed as **Flight Levels** rather than feet:

| Flight Level | Altitude (feet) | Notes                               |
| ------------ | --------------- | ----------------------------------- |
| `FL100`      | 10,000 ft       | US Class A airspace begins at FL180 |
| `FL180`      | 18,000 ft       | Transition altitude in US           |
| `FL350`      | 35,000 ft       | Typical cruising altitude           |
| `FL410`      | 41,000 ft       | Near service ceiling for most jets  |
| `FL450`      | 45,000 ft       | High-altitude jets, military        |
| `GND`        | On ground       | Aircraft on the ground              |

### Trend Indicators

| Symbol | Meaning                                  |
| ------ | ---------------------------------------- |
| `↑`    | Climbing (vertical rate > 300 ft/min)    |
| `↓`    | Descending (vertical rate < -300 ft/min) |
| (none) | Level flight (within ±300 ft/min)        |

## Common ICAO Aircraft Type Codes

The type code (shown in magenta) is the ICAO aircraft type designator:

### Airbus

| Code | Aircraft           | Notes                    |
| ---- | ------------------ | ------------------------ |
| A20N | Airbus A320neo     | New engine option        |
| A21N | Airbus A321neo     |                          |
| A319 | Airbus A319        | Shortened A320           |
| A320 | Airbus A320        | Most common narrow-body  |
| A321 | Airbus A321        | Stretched A320           |
| A332 | Airbus A330-200    | Wide-body twin           |
| A333 | Airbus A330-300    | Stretched A330           |
| A339 | Airbus A330-900neo |                          |
| A343 | Airbus A340-300    | Quad-engine long-haul    |
| A359 | Airbus A350-900    | Modern wide-body         |
| A35K | Airbus A350-1000   | Stretched A350           |
| A388 | Airbus A380-800    | Double-decker superjumbo |

### Boeing

| Code | Aircraft         | Notes                   |
| ---- | ---------------- | ----------------------- |
| B37M | Boeing 737 MAX 7 |                         |
| B38M | Boeing 737 MAX 8 | Most common MAX variant |
| B39M | Boeing 737 MAX 9 |                         |
| B734 | Boeing 737-400   | Classic series          |
| B738 | Boeing 737-800   | Most common 737 variant |
| B739 | Boeing 737-900   |                         |
| B744 | Boeing 747-400   | Classic jumbo           |
| B748 | Boeing 747-8     | Latest 747              |
| B752 | Boeing 757-200   |                         |
| B763 | Boeing 767-300   |                         |
| B772 | Boeing 777-200   |                         |
| B77L | Boeing 777-200LR | Long-range variant      |
| B77W | Boeing 777-300ER | Most common 777         |
| B788 | Boeing 787-8     | Dreamliner              |
| B789 | Boeing 787-9     | Most common 787         |
| B78X | Boeing 787-10    | Stretched Dreamliner    |

### Regional / Other

| Code | Aircraft                 | Notes                   |
| ---- | ------------------------ | ----------------------- |
| E75L | Embraer E175 (long wing) | Regional jet            |
| E190 | Embraer E190             |                         |
| E195 | Embraer E195             |                         |
| E290 | Embraer E190-E2          | New generation          |
| CRJ2 | Bombardier CRJ-200       | 50-seat regional        |
| CRJ7 | Bombardier CRJ-700       |                         |
| CRJ9 | Bombardier CRJ-900       |                         |
| C172 | Cessna 172 Skyhawk       | Most common GA aircraft |
| C208 | Cessna 208 Caravan       | Turboprop               |
| PC12 | Pilatus PC-12            | Executive turboprop     |
| GLF6 | Gulfstream G650          | Business jet            |
| BCS1 | Airbus A220-100          | Formerly Bombardier CS  |
| BCS3 | Airbus A220-300          |                         |

## Aircraft Enrichment

WaveKit fills in who an aircraft is from **free sources that need no API key**,
in three layers. **Online lookups are off by default**: until you turn them on
(`aircraftInfo.online: true` or **Settings › Map › Online aircraft lookups**),
nothing about the aircraft you receive leaves the station and the database
download below does not run either.

1. **Local, instant, offline.** The country comes from the ICAO address block.
   The [tar1090-db](https://github.com/wiedehopf/tar1090-db) aircraft table
   (built from the [Mictronics database](https://www.mictronics.de/aircraft-database/),
   about 9 MB compressed and 34 MB unpacked, downloaded by the core 20 s after start, or 20 s after online
   lookups are turned on, and refreshed every 7 days while they stay on; turning
   them off cancels a download or an import in progress) gives the registration, type, year and military/interesting/PIA/LADD
   flags. It is stored in `<stateDir>/aircraft-db.sqlite`. A worker thread
   builds each new copy (about 500,000 aircraft) beside the current one and the
   core swaps it in when complete, so lookups and the rest of the core keep
   running during the import, from the previous copy until the swap.
   WaveKit stops a refresh above 32 MiB downloaded or 128 MiB unpacked.
   It removes the partial files and keeps the current database and refresh date.
   A bundled airline table from [OpenFlights](https://openflights.org/data)
   (Open Database License) maps a callsign prefix to an airline
   (`AFR1234` to Air France).
2. **On-disk cache.** Every online answer, including "not found", is kept in
   `<stateDir>/aircraft-info.sqlite`, so a restart or an offline core keeps
   what it learned. Expired answers are pruned every hour and the cache holds
   at most 100,000 answers (about 50 MB); past that, the answers closest to
   expiry go first. Airframes are kept 30 days (7 days when unknown), photos
   30 days, callsign routes 12 hours. Airlines learned online are kept 90 days
   and used offline.
3. **Online, in the background.** [adsbdb.com](https://www.adsbdb.com) for the
   airframe and for the airline and **planned route** of a callsign,
   [hexdb.io](https://hexdb.io) when adsbdb doesn't know the airframe, and the
   [Planespotters.net](https://www.planespotters.net) public photo API for a
   photo. Lookups are queued at 1 request per second. After 3 failures in a
   row a source pauses for 5 minutes, then 10, up to an hour, and the other
   sources keep working. An aircraft whose lookup failed is retried 10 minutes
   later if it is still in range. The switch is checked again right before
   every request, so turning lookups off stops a lookup already under way
   before its next request (hexdb, Planespotters).

Results reach clients as an `aircraft:update` event as soon as they arrive.
The local database also maps a registration back to its ICAO address
(`hexForRegistration`), for decoders such as ACARS that name aircraft by
registration, with or without the dash (`.ZZWKB` finds `ZZ-WKB`). No decoder
calls it yet. Every registration the local database or an online source gives an
ICAO address also becomes a `database` link in the
[aircraft identity registry](AIRCRAFT-DATALINK.md), weaker than a pairing seen on
the air.

### Enriched Fields

All fields live under `identification` and are optional.

| Field             | Example                                    | Source                                      |
| ----------------- | ------------------------------------------ | ------------------------------------------- |
| `registration`    | `ZZ-WKA`                                   | tar1090-db, else adsbdb or hexdb            |
| `typeCode`        | `A320`                                     | tar1090-db, else adsbdb or hexdb            |
| `typeDescription` | `A320 214`                                 | adsbdb or hexdb, else tar1090-db            |
| `manufacturer`    | `Airbus`                                   | adsbdb or hexdb                             |
| `operator`        | `WaveKit Swiss`                            | adsbdb or hexdb, else tar1090-db owner      |
| `operatorCode`    | `WKS`                                      | adsbdb or hexdb                             |
| `country`         | `Switzerland`                              | ICAO address block                          |
| `countryIso`      | `CH`                                       | adsbdb, else ICAO address block             |
| `year`            | `2005`                                     | tar1090-db                                  |
| `flags`           | `{ military: true }`                       | tar1090-db                                  |
| `airline`         | `{ name: "Air France", icao: "AFR", … }`   | adsbdb, else the bundled OpenFlights table  |
| `route`           | `{ origin: { iata: "ORY" }, destination }` | adsbdb (crowd-sourced, see below)           |
| `photo`           | `{ thumbnailUrl, largeUrl, photographer }` | Planespotters, else airport-data via adsbdb |
| `imageUrl`        | `https://t.plnspttrs.net/…`                | Same as `photo.thumbnailUrl`, older clients |
| `source`          | `local`, `adsbdb`, `hexdb`                 | Where the identity fields came from         |

The **route** belongs to the callsign, not the airframe, and comes from a
crowd-sourced database: it can be old or wrong. Present it as the planned
route. It is dropped as soon as the aircraft changes callsign. The core keeps
`route.plausible` current as the aircraft moves: `false` when it flies more
than 100° away from the bearing to the destination while more than 80 km from
the origin and 30 km from the destination; `true` otherwise, also without a
position or track. Near those bounds the verdict has hysteresis, so it does not
flicker while an aircraft turns or holds on an edge: a route shown as plausible
turns implausible only past 110° off course and beyond 85 km from the origin and
35 km from the destination, and turns plausible again within 90°, or within
75 km of the origin or 25 km of the destination. It is also `false` when the
flight phase contradicts the route:

- below 10,000 ft, more than 120 km from both airports of a route at least
  300 km long, and on the ground or climbing or descending at 500 ft/min or
  more: the aircraft is departing from or landing at a third airport (level
  commuter sectors keep their route);
- on a route at least 200 km long, within 30 km of the destination and closer
  to it than to the origin, climbing at 1,000 ft/min or more and above 5,000 ft
  or 15 km out: a climb-out on the return leg (a missed approach close to the
  runway keeps the route; on the ground at the destination it has arrived);
- on a route at least 200 km long, within 80 km of the origin and closer to it
  than to the destination, descending at 1,000 ft/min or more: an arrival on
  the return leg.

The altitude and distance bounds have the same kind of hysteresis (9,000 ft and
125 km to turn implausible, 11,000 ft or 115 km to fit again; the 30 km and
80 km slacks move by 5 km as above). A route shown as implausible, by any rule,
stays so while the aircraft levels off or changes rate: the phase rules clear
it only on a clear rate the other way (500 ft/min) or once it is clear of their
bounds. Hide the route when it is
`false`; older cores omit it.

A **photo** must be shown with its photographer and a link to `photo.link`
(Planespotters' terms). The browser loads it straight from the Planespotters
image server, not through the core: that server sees the IP address of the
browser viewing the map and which airframe is looked at. `photo` and `imageUrl`
are therefore sent only while online lookups are on. While they are off, they
are left out even when a photo from earlier is still in the cache, and aircraft
already on the map lose theirs when the switch goes off, so the browser fetches
no third-party image.

### Aircraft Photos in the CLI

When available, a clickable 📷 icon appears at the end of the aircraft row. Click it (in supported terminals like iTerm2, Terminal.app, VS Code) to open the aircraft photo.

### Enrichment Settings

```yaml
aircraftInfo:
  online: false # default; true allows adsbdb, hexdb and Planespotters lookups and the tar1090-db download
  localDb:
    enabled: true # use tar1090-db (downloaded only while online lookups are on)
    url: https://github.com/wiedehopf/tar1090-db/raw/refs/heads/csv/aircraft.csv.gz
    refreshDays: 7
```

Environment overrides: `WAVEKIT_AIRCRAFT_INFO__ONLINE=true`,
`WAVEKIT_AIRCRAFT_INFO__LOCAL_DB=false`. Without `node:sqlite` the cache stays
in memory and the local database is off. To refresh the airline table, run
`node scripts/aircraft-data/build-airlines.mjs`.

## API Reference

### REST Endpoints

#### GET /api/aircraft

Returns all currently tracked aircraft.

```bash
curl http://localhost:9000/api/aircraft
```

Response: Array of `AircraftState` objects.

#### GET /api/aircraft/:icao

Returns a single aircraft by ICAO hex address.

```bash
curl http://localhost:9000/api/aircraft/4B1808
```

### WebSocket Events

Subscribe to the `aircraft` channel for real-time updates:

```javascript
ws.send(JSON.stringify({ type: "subscribe", channels: ["aircraft"] }))
```

#### Event Types

| Event             | Payload                | Description                      |
| ----------------- | ---------------------- | -------------------------------- |
| `aircraft:new`    | `AircraftState`        | New aircraft first detected      |
| `aircraft:update` | `AircraftState`        | Aircraft data changed            |
| `aircraft:lost`   | `{ icao: string }`     | Aircraft timed out (60s no data) |
| `aircraft:stats`  | `AircraftTrackerStats` | Periodic statistics (every 10s)  |

## Configuration

### readsb Decoder

Configure ADS-B decoding in your config file:

```yaml
decoders:
  - id: adsb
    type: readsb
    enabled: true
    options:
      gain: 49.6 # RTL-SDR gain (0-49.6)
      ppm: 0 # Frequency correction
      outputFormat: json # json, sbs, or beast
```

### Sample Rate Requirements

ADS-B decoding requires adequate sample rate:

| Sample Rate | Status         | Notes                               |
| ----------- | -------------- | ----------------------------------- |
| 2.4 Msps    | ✅ Recommended | Tested, reliable                    |
| 2.0 Msps    | ⚠️ May work    | Minimum for decoder timing          |
| < 2.0 Msps  | ❌ Fails       | Insufficient for ADS-B pulse timing |

### Frequency

ADS-B operates on **1090 MHz**. Tune your SDR to this frequency:

Tune to 1090 MHz in the web app, or through the API (`/api/tuner/:sourceId/frequency`, see
[API](API.md)). When you retune near 1090 MHz,
WaveKit can raise the sample rate to the 2.4 Msps readsb needs on its own. It does so only
when WaveKit controls the tuner itself (internal control mode), the policy is on
(`decoderPolicy.rateRaise`, default on), readsb is not switched off and does not have a
dongle of its own, and the rate is below 2.4 Msps; it never lowers a higher rate. The
previous rate comes back at your next retune once you tune out of readsb's reach, or after
you turn readsb off; turning readsb off does not change the rate by itself. Otherwise set
2.4 Msps yourself
(`/api/tuner/:sourceId/sample-rate`).

## Signal Quality

The CLI dashboard shows signal quality indicators when available:

| Indicator | RSSI (dBFS) | Meaning |
| --------- | ----------- | ------- |
| `▓▓▓`     | > -10       | Strong  |
| `▓▓░`     | -10 to -20  | Good    |
| `▓░░`     | -20 to -30  | Fair    |
| `░░░`     | < -30       | Weak    |

## Parsed Fields Reference

### Core Identity

| Field      | Example  | Description                                        |
| ---------- | -------- | -------------------------------------------------- |
| `icao`     | `A12345` | 24-bit ICAO address (Mode S transponder code, hex) |
| `callsign` | `UAL123` | Flight identifier broadcast by aircraft            |
| `squawk`   | `1200`   | Transponder code set by pilot (4-digit octal, 0-7) |

### Position

| Field | Example  | Description                                                  |
| ----- | -------- | ------------------------------------------------------------ |
| `lat` | `40.71`  | Latitude in decimal degrees (-90 to +90)                     |
| `lon` | `-74.01` | Longitude in decimal degrees (-180 to +180)                  |
| `nic` | `8`      | Navigation Integrity Category (0-11, higher = more accurate) |

### Altitude

| Field      | Example | Description                                                |
| ---------- | ------- | ---------------------------------------------------------- |
| `baro`     | `35000` | Barometric altitude in feet (pressure-corrected)           |
| `geom`     | `35200` | Geometric/GNSS altitude in feet (GPS-based, more accurate) |
| `baroRate` | `1500`  | Vertical rate from barometer (ft/min, positive = climbing) |
| `geomRate` | `1480`  | Vertical rate from GPS (ft/min)                            |
| `onGround` | `false` | True if aircraft is on the ground                          |

### Velocity

| Field        | Example | Description                                            |
| ------------ | ------- | ------------------------------------------------------ |
| `gs`         | `450`   | Ground speed in knots (nautical miles per hour)        |
| `tas`        | `480`   | True airspeed in knots                                 |
| `ias`        | `280`   | Indicated airspeed in knots                            |
| `mach`       | `0.78`  | Mach number                                            |
| `track`      | `270`   | Track over ground in degrees (0-359, clockwise from N) |
| `trackRate`  | `0.5`   | Rate of track change (deg/sec, positive = right turn)  |
| `magHeading` | `268`   | Magnetic heading in degrees                            |

### Navigation (Autopilot Intent)

| Field         | Example                 | Description                         |
| ------------- | ----------------------- | ----------------------------------- |
| `altitudeMcp` | `36000`                 | Selected altitude on MCP/FCU (feet) |
| `heading`     | `270`                   | Selected heading (degrees)          |
| `qnh`         | `1013.2`                | Altimeter setting (hPa/millibars)   |
| `modes`       | `["autopilot", "lnav"]` | Active navigation modes             |

### Signal Quality

| Field      | Example | Description                                         |
| ---------- | ------- | --------------------------------------------------- |
| `rssi`     | `-25.3` | Signal strength in dBFS (-50 to 0, higher = better) |
| `messages` | `1523`  | Total message count from this aircraft              |
| `seen`     | `0.2`   | Seconds since last message                          |
| `seenPos`  | `1.5`   | Seconds since last position update                  |

## Troubleshooting

### No Aircraft Detected

1. **Check frequency**: Must be tuned to 1090 MHz
2. **Check sample rate**: Must be ≥ 2.0 Msps (2.4 Msps recommended)
3. **Check antenna**: Use an appropriate 1090 MHz antenna (not a random wire)
4. **Check location**: Need clear sky view; buildings block signals
5. **Check decoder status**: `curl http://localhost:9000/api/decoders`

### Enrichment Not Working

1. **Online lookups are off by default**: turn them on in **Settings › Map ›
   Online aircraft lookups** or with `aircraftInfo.online: true`. Offline is
   fine after that: registration and type still come from the local database
   once it has been downloaded once (look for "Local aircraft database
   updated" in the log)
2. **Check network**: api.adsbdb.com, hexdb.io and api.planespotters.net must
   be reachable for airline, route and photo; a source that keeps failing
   pauses for up to an hour
3. **Check config**: `aircraftInfo.online` and `aircraftInfo.localDb.enabled`.
   **Settings › Map › Online aircraft lookups** in the web app (`PUT /api/aircraft/info`)
   overrides `aircraftInfo.online` and is kept across restarts; `GET /api/aircraft/info`
   shows which one applies (`onlineFrom`)
4. **Not all aircraft**: Some aircraft (especially GA) are in no database, and
   many callsigns have no known route

### Missing Fields

This is **normal behavior**—see "Why Different Rows Show Different Data" above. Aircraft don't broadcast all fields in every message. Wait a few seconds for data to accumulate.

## References

- **ADS-B Specification**: DO-260B (RTCA)
- **Mode S**: ICAO Annex 10, Volume IV
- **hexdb.io**: https://hexdb.io/
- **readsb**: https://github.com/wiedehopf/readsb
- **Squawk Codes**: FAA JO 7110.66 (NATA/NATCA)
