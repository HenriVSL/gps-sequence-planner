# GPS Sequence Planner

Plan waypoints on a map of Finland, chain them into **sequences** (routes) for walking with a GPS,
and export them for Garmin devices (GPX) or as text in any format you like (templates and regex).

Runs **fully offline**: a small Python server (standard library only, no `pip install`) serves the
web UI, an offline vector map of Finland, and your project files.

![Sequences on the offline map of Helsinki](docs/screenshots/sequences.png)

## Quick start

```
git clone https://github.com/HenriVSL/gps-sequence-planner.git
cd gps-sequence-planner
python3 setup_offline.py      # once, with internet: downloads the offline map of Finland (~2.2 GB)
python3 server.py --open      # then, any time, no internet needed
```

The app opens at <http://127.0.0.1:8787/>. To try it with sample data, go to Import and choose
`examples/helsinki-demo.json`: three walking routes in central Helsinki.

Requirements: Python 3.9+ (nothing to install) and a current browser with WebGL (Firefox, Chrome,
Edge or Safari).

## Screenshots

| Waypoints: edit, any coordinate format | Export: sequences by waypoint number |
|---|---|
| ![Waypoints](docs/screenshots/waypoints.png) | ![Export](docs/screenshots/export.png) |

**Coordinate converter:** paste a coordinate in any format into the go-to box.

![Converter](docs/screenshots/convert.png)

## Offline map

`python3 setup_offline.py` (same as `setup_offline.py map`) downloads the prebuilt map from this
repository's [Releases](https://github.com/HenriVSL/gps-sequence-planner/releases). The file is
about 2.2 GB, more than GitHub's 2 GiB limit per file, so it is published in parts. The script
downloads them (resuming if interrupted), checks each part with SHA-256, and reassembles
`data/maps/finland.pmtiles`.

Without internet, you can also download those files manually: see
[Installing on a computer without internet](#installing-on-a-computer-without-internet).

The map covers Finland plus a ~20 km border margin: roads, paths, buildings, water, forests and
place names down to zoom 15, sharp at any zoom. Map data © OpenStreetMap contributors (ODbL).

You can also get the map from somewhere other than GitHub, e.g. a shared drive or USB stick
holding `finland.manifest.json` and the `finland.pmtiles.NNN` parts:

```
python3 setup_offline.py map --url /media/usb/maps/
python3 setup_offline.py map --url https://example.org/maps/
```

Every `.pmtiles` file in `data/maps/` appears in the Map list. The JavaScript libraries, fonts and
map icons are already in the repository (`static/vendor`, `static/assets`);
`setup_offline.py assets` re-downloads them if needed.

### Installing on a computer without internet

No setup step is needed. Copy the map files into the app's `data/maps/` folder and start the
server. The offline computer only needs Python 3.9+ and a browser.

**1. On any connected computer**, download:

- **The app:** on the [repository page](https://github.com/HenriVSL/gps-sequence-planner), choose
  *Code → Download ZIP*.
- **The map:** from the [latest map release](https://github.com/HenriVSL/gps-sequence-planner/releases),
  download **every** `finland.pmtiles.NNN` file (currently `.001` and `.002`), plus
  `finland.manifest.json`.

**2. On the offline computer**, unzip the app and put the map files here:

```
gps-sequence-planner/          <- the unzipped app folder
  server.py
  setup_offline.py
  static/
  data/                        <- create data/ and maps/ if they do not exist yet
    maps/
      finland.pmtiles.001      <- the downloaded map files
      finland.pmtiles.002
      finland.manifest.json
```

Don't join the parts: the server reads them as one map. Dropping them straight into the app
folder, next to `server.py`, also works.

**3. Start the app:**

```
python3 server.py --offline --open
```

The server should print a line like `offline map: finland (2153 MB, read from 2 parts)`. If a
part is missing or incomplete, it says which one, and the app shows the same message.

To check the files against their SHA-256 checksums, or to join them into a single
`finland.pmtiles`, run `python3 setup_offline.py map --url <folder with the files>`. This works
offline too.

### Building and publishing a new map (maintainers)

```
python3 setup_offline.py build                  # extract from the latest Protomaps build (~2 GB download)
python3 setup_offline.py build --maxzoom 13     # smaller, less detail
python3 setup_offline.py build --bbox 24.5,60.0,25.5,60.5 --name helsinki   # just an area
python3 setup_offline.py publish                # split into 1900 MiB parts + manifest, upload as
                                                #   release "map-finland-<date>" (needs `gh` login)
python3 setup_offline.py publish --dry-run      # only write the parts to data/release/
```

`build` cuts the map out of the daily [Protomaps](https://docs.protomaps.com/basemaps/downloads)
OpenStreetMap build with the official [`pmtiles`](https://github.com/protomaps/go-pmtiles) tool,
which it downloads into `tools/`. `map` always installs the newest release that contains a map
manifest. Maps go only into releases, never into git.

### Optional online layers (cached for offline use)

In the **Map** dropdown:

- **OpenTopoMap**: topographic, with contours and hillshading.
- **Esri World Imagery**: satellite.
- **Maanmittauslaitos** Maastokartta, Taustakartta and Ortokuva (aerial photos): add a free API
  key (from maanmittauslaitos.fi) in Settings.

Every tile you view is stored in `data/tilecache/` and keeps working offline. Settings can also
download a satellite or MML layer for the current view ahead of a trip. OSM and OpenTopoMap tiles
are only cached as you view them, because their usage policies forbid bulk downloads.

## Using it

| | |
|---|---|
| **A** | Add-waypoint mode: click the map to drop waypoints. Drag markers to move them. |
| **S** | Build-sequence mode: click waypoints in order to append them to the active sequence. Clicking empty map creates a waypoint and appends it. |
| **Esc** | Back to pan / select |
| **Del** | Delete selected waypoints |
| **L** | Toggle marker labels |
| **Ctrl+Z / Ctrl+Shift+Z** | Undo / redo |
| Go-to box | Paste a coordinate in any format. The popup shows it in every format and can add it as a waypoint. |

- Waypoints have a stable **number**, a name, a description and a Garmin symbol. *Renumber…* renumbers them 1…N.
- A sequence is an ordered list of waypoint references. The same waypoint can appear more than once. It shows leg distances, bearings and the total length. Drag ⋮⋮ to reorder, and ⤓ sets the insert point.
- *New from list…* builds a sequence from text such as `1, 4, 7, 2` (numbers or names).
- Projects autosave to `data/projects/<name>.json`, with 3 rolling backups and a browser-side copy.

### Coordinate formats (input and output)

| id | example |
|---|---|
| dd | `60.169860, 24.938379` |
| dd_h | `N60.169860° E24.938379°` |
| ddm | `N60° 10.192' E24° 56.303'` (Garmin default) |
| dms | `N60° 10' 11.5" E24° 56' 18.2"` |
| ddmmss | `N601012 E0245618`: packed NDDMMSS (lat) and EDDDMMSS (lon), zero-padded, hemisphere letter first |
| ddmmss_plain | `601012 0245618`: the same digits without letters; south/west get a leading `-` |
| utm | `35V 385610 6672114` |
| mgrs | `35VLG 85609 72113` |
| tm35 | `N 6672114 E 385610`: ETRS-TM35FIN, the Finnish national grid |

Input is lenient: decimal commas (`60,1699 24,9384`), hemisphere letters before or after, `°'"`
or `′″` symbols, `P=… I=…` labels, either axis order, `geo:` URIs. KKJ/YKJ grid coordinates
are recognised but not converted.

## Export

Waypoints and sequences are exported as **separate files**.

**Waypoints file**
- *GPX (Garmin)*, the default: GPX 1.1 `<wpt>` with name, description and symbol. Choose whether `<name>` is the name, the number, or `001 Name`.
- *Text / template*: see below.

**Sequences file**
- *GPX routes* (`<rte>`), the default for Garmin handhelds. Route point names match the waypoint names.
- *GPX tracks* (`<trk>`), for watches and devices that follow a line.
- *Text*: waypoints are referenced **by number** by default (`Morning: 1, 3, 2, 4, 1`), or by name or by coordinates.

To put files on a Garmin, copy the `.gpx` to `Garmin/GPX/` on the device over USB, or use Garmin
BaseCamp or Garmin Explore.

### Templates

Text exports use placeholders: `{num}`, `{name}`, `{desc}`, `{sym}`, `{lat}`, `{lon}`, `{coord}`,
`{utm_zone}`, `{utm_e}`, `{utm_n}`, `{mgrs}`, `{tm35_n}`, `{tm35_e}`, `{index}`, `{count}`.
Sequences add `{seq_name}`, `{seq_index}`, `{seq_count}`, `{length_km}`, `{items}`; and per point
`{ref}`, `{n}`, `{leg_km}`, `{leg_m}`, `{bearing}`, `{cum_km}`.

Separate degree/minute/second parts (whole seconds, zero-padded, same rounding as the packed
format): `{lat_h}` `{lat_deg}` `{lat_min}` `{lat_sec}` and `{lon_h}` `{lon_deg}` `{lon_min}` `{lon_sec}`.
For example, `{lat_deg}{lat_min}{lat_sec}{lat_h}` gives `614039N`, and `{lon_h}{lon_deg}{lon_min}{lon_sec}` gives `E0242125`.

Modifiers: `{num:03}` → `007`, `{lat:5}` → 5 decimals, `{lat:ddm}`, `{coord:mgrs}`,
`{coord:ddm.4}`, `{lat:ddmmss}` → `N614039`, `{lon:ddmmss_plain}` → `0242125`, `{name:upper|14}`, `{name:csv}` / `xml` / `json`. `\n` and `\t` work in every field.

**Regex rules** (find, replace, flags) run in order on the finished text, e.g. `(\d)\.(\d)` → `$1,$2`
for decimal commas. A **filter regex** limits which waypoints are exported. Presets are included
(CSV, Excel-FI CSV, Garmin-style, TM35FIN, MGRS, packed DDMMSS, JSON lines, Markdown) and you can save your own.

## Import

- **GPX**: waypoints, routes and tracks become waypoints and sequences. Duplicates (same name within 10 m) are reused.
- **Text, auto-detect**: one waypoint per line, any coordinate format. A leading number becomes the waypoint number and the remaining text the name.
- **Text, regex**: named groups `(?<coord>…)`, or `(?<lat>…)` plus `(?<lon>…)`, or the separate parts
  `(?<lat_h>…)` `(?<lat_deg>…)` `(?<lat_min>…)` `(?<lat_sec>…)` and the same with `lon_`. Optionally `(?<name>…)`, `(?<num>…)`, `(?<desc>…)`, `(?<sym>…)`. Example patterns are included.
- **Project JSON backup**: opens as a new project.

Files can be dropped anywhere on the window.

## Server options

```
python3 server.py --port 9000
python3 server.py --offline        # never touch the network; cached tiles only
python3 server.py --host 0.0.0.0   # reach it from your phone/LAN (no authentication!)
```

## Files

```
server.py            local server (stdlib)
setup_offline.py     one-time download of map + assets
static/              web app (vanilla JS modules, MapLibre GL, PMTiles)
tools/               Finland extraction outline; pmtiles binary after setup
examples/            helsinki-demo.json sample project
docs/screenshots/    README images
data/                your data (not in git): maps/, projects/, tilecache/, settings.json, config.json
tests/               node tests/coords.test.mjs && node tests/export.test.mjs
```

## Licences and credits

- The code is under the [MIT License](LICENSE). This covers the app itself, not the map data or the
  bundled third-party components listed below.
- Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), available
  under the Open Database License (ODbL 1.0). Anyone redistributing the map file must keep this
  attribution and keep the map under the ODbL.
- Vector tiles and map style: [Protomaps](https://protomaps.com) basemaps (BSD-3-Clause).
- See [THIRD_PARTY.md](THIRD_PARTY.md) for the bundled libraries, fonts and icons.
