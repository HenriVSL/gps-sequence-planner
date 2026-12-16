# Third-party components

Bundled in this repository (`static/vendor`, `static/assets`) so the app works offline:

| Component | Version | Licence | Source |
|---|---|---|---|
| MapLibre GL JS | 6.22.0 | BSD-3-Clause (`static/vendor/maplibre/LICENSE.txt`) | https://github.com/maplibre/maplibre-gl-js |
| PMTiles (JS) | 4.5.0 | BSD-3-Clause | https://github.com/protomaps/PMTiles |
| @protomaps/basemaps | 5.7.2 | BSD-3-Clause | https://github.com/protomaps/basemaps |
| Noto Sans glyphs | | SIL Open Font License 1.1 (`static/assets/fonts/OFL.txt`) | https://github.com/protomaps/basemaps-assets |
| Map icons (sprites v4) | | MIT (derived from tangrams/icons) | https://github.com/protomaps/basemaps-assets |

Downloaded at setup time, not in git:

| Component | Licence | Source |
|---|---|---|
| Offline map data (`data/maps/*.pmtiles`, release assets) | ODbL 1.0, © OpenStreetMap contributors | https://www.openstreetmap.org/copyright |
| `pmtiles` CLI (only for `setup_offline.py build`) | BSD-3-Clause | https://github.com/protomaps/go-pmtiles |

`tools/finland_region.geojson` (the extraction outline) is derived from Natural Earth
(public domain).

Optional online layers have their own terms: OpenStreetMap tile usage policy, OpenTopoMap
(CC-BY-SA), Esri World Imagery, and Maanmittauslaitos open data (CC BY 4.0).
