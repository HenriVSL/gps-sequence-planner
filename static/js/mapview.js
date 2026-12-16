// Map: MapLibre with offline PMTiles vector basemap, optional cached raster layers,
// waypoint markers and sequence lines.
import * as maplibregl from '../vendor/maplibre/maplibre-gl.mjs';

const ORIGIN = location.origin;
const FINLAND_BOUNDS = [[19.0, 59.4], [31.7, 70.15]];

let protocolAdded = false;

export class MapView extends EventTarget {
  constructor(container, status) {
    super();
    this.status = status; // from /api/status
    this.markers = new Map(); // wpId -> {marker, el}
    this.base = null;
    this.overlayData = { type: 'FeatureCollection', features: [] };
    this.arrowData = { type: 'FeatureCollection', features: [] };
    this.lastDragEnd = 0;

    if (!protocolAdded && window.pmtiles) {
      const protocol = new window.pmtiles.Protocol();
      maplibregl.addProtocol('pmtiles', protocol.tile);
      protocolAdded = true;
    }

    this.map = new maplibregl.Map({
      container,
      style: { version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#e8e4da' } }] },
      bounds: FINLAND_BOUNDS,
      maxPitch: 0,
      dragRotate: false,
      attributionControl: { compact: true },
      fadeDuration: 0,
    });
    this.map.touchZoomRotate.disableRotation();
    this.map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
    this.map.addControl(new maplibregl.ScaleControl({ unit: 'metric', maxWidth: 140 }), 'bottom-right');
    try {
      this.map.addControl(new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: true }), 'top-right');
    } catch { /* geolocation unavailable */ }

    this.map.on('click', (e) => {
      if (e.originalEvent?.target?.closest?.('.wp-marker')) return;
      this.emit('mapclick', { lat: e.lngLat.lat, lon: e.lngLat.lng });
    });
    this.map.on('mousemove', (e) => this.emit('cursor', { lat: e.lngLat.lat, lon: e.lngLat.lng }));
    this.map.on('moveend', () => this.emit('view', this.getView()));
    this.map.on('style.load', () => this.installOverlay());
    this.map.on('error', (e) => {
      const msg = e?.error?.message || '';
      if (!/404|Failed to fetch|NetworkError|AJAXError/i.test(msg)) console.warn('map error', e.error || e);
    });
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  getView() {
    const c = this.map.getCenter();
    return { lat: c.lat, lon: c.lng, zoom: this.map.getZoom() };
  }

  setView(v) {
    if (v && Number.isFinite(v.lat)) this.map.jumpTo({ center: [v.lon, v.lat], zoom: v.zoom ?? 12 });
  }

  // ------------------------------------------------------------ base layers
  baseOptions() {
    const opts = [];
    for (const m of this.status?.maps || []) {
      for (const flavor of ['light', 'dark', 'grayscale', 'white']) {
        opts.push({ id: `pm:${m.name}:${flavor}`, label: `Offline: ${m.name} (${flavor})`, kind: 'pmtiles', map: m, flavor, offline: true });
      }
    }
    for (const l of this.status?.layers || []) {
      if (!l.available) continue;
      opts.push({ id: `raster:${l.id}`, label: l.name + (l.has_cache ? ' — cached tiles work offline' : ''), kind: 'raster', layer: l, offline: false });
    }
    return opts;
  }

  setBase(id, { lang = 'fi' } = {}) {
    const opt = this.baseOptions().find((o) => o.id === id) || this.baseOptions()[0];
    if (!opt) return null;
    this.base = opt.id;
    this.lang = lang;
    let style;
    if (opt.kind === 'pmtiles') {
      const B = window.basemaps;
      style = {
        version: 8,
        glyphs: `${ORIGIN}/assets/fonts/{fontstack}/{range}.pbf`,
        sprite: `${ORIGIN}/assets/sprites/v4/${opt.flavor}`,
        sources: {
          protomaps: {
            type: 'vector', url: `pmtiles://${ORIGIN}${opt.map.url}`,
            attribution: '<a href="https://openstreetmap.org/copyright">© OpenStreetMap contributors</a> · <a href="https://protomaps.com">Protomaps</a>',
          },
        },
        layers: B.layers('protomaps', B.namedFlavor(opt.flavor), { lang }),
      };
    } else {
      const l = opt.layer;
      style = {
        version: 8,
        glyphs: `${ORIGIN}/assets/fonts/{fontstack}/{range}.pbf`,
        sources: {
          raster: { type: 'raster', tiles: [`${ORIGIN}/tiles/${l.id}/{z}/{x}/{y}`], tileSize: 256, maxzoom: l.maxzoom, attribution: l.attribution },
        },
        layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#ddd' } }, { id: 'raster', type: 'raster', source: 'raster' }],
      };
    }
    this.map.setStyle(style, { diff: false });
    return opt;
  }

  // ------------------------------------------------------------ overlay (sequences)
  installOverlay() {
    const m = this.map;
    if (m.getSource('seq')) return;
    if (!m.hasImage('seq-arrow')) {
      const s = 32, c = document.createElement('canvas');
      c.width = c.height = s;
      const g = c.getContext('2d');
      g.fillStyle = '#ffffff'; g.strokeStyle = '#000000'; g.lineWidth = 2;
      g.beginPath(); g.moveTo(8, 6); g.lineTo(26, 16); g.lineTo(8, 26); g.lineTo(12, 16); g.closePath(); g.fill(); g.stroke();
      m.addImage('seq-arrow', g.getImageData(0, 0, s, s), { pixelRatio: 2 });
    }
    m.addSource('seq', { type: 'geojson', data: this.overlayData });
    m.addSource('seq-preview', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    m.addLayer({
      id: 'seq-casing', type: 'line', source: 'seq',
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: { 'line-color': '#ffffff', 'line-width': ['case', ['get', 'active'], 7, 4], 'line-opacity': 0.85 },
    });
    m.addLayer({
      id: 'seq-line', type: 'line', source: 'seq',
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: { 'line-color': ['get', 'color'], 'line-width': ['case', ['get', 'active'], 4, 2], 'line-opacity': ['case', ['get', 'active'], 1, 0.6] },
    });
    m.addLayer({
      id: 'seq-arrows', type: 'symbol', source: 'seq',
      layout: {
        'symbol-placement': 'line', 'symbol-spacing': 90, 'icon-image': 'seq-arrow', 'icon-size': ['case', ['get', 'active'], 0.9, 0.6],
        'icon-allow-overlap': true, 'icon-ignore-placement': true, 'icon-rotation-alignment': 'map',
      },
    });
    m.addLayer({
      id: 'seq-preview', type: 'line', source: 'seq-preview',
      paint: { 'line-color': '#333', 'line-width': 2, 'line-dasharray': [2, 2] },
    });
  }

  setSequences(project, activeSeqId) {
    const byId = new Map(project.waypoints.map((w) => [w.id, w]));
    const feats = [];
    const seqs = [...project.sequences].sort((a, b) => (a.id === activeSeqId) - (b.id === activeSeqId));
    for (const s of seqs) {
      if (s.visible === false && s.id !== activeSeqId) continue;
      const coords = s.items.map((id) => byId.get(id)).filter(Boolean).map((w) => [w.lon, w.lat]);
      if (coords.length < 2) continue;
      feats.push({ type: 'Feature', properties: { id: s.id, color: s.color, active: s.id === activeSeqId }, geometry: { type: 'LineString', coordinates: coords } });
    }
    this.overlayData = { type: 'FeatureCollection', features: feats };
    this.map.getSource('seq')?.setData(this.overlayData);
  }

  setPreviewLine(coords) {
    const data = { type: 'FeatureCollection', features: coords && coords.length > 1 ? [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: coords } }] : [] };
    this.map.getSource('seq-preview')?.setData(data);
  }

  // ------------------------------------------------------------ markers
  syncMarkers(project, { selected = new Set(), activeSeq = null, showLabels = true } = {}) {
    const seen = new Set();
    const inSeq = new Map(); // wpId -> positions in active sequence
    if (activeSeq) activeSeq.items.forEach((id, i) => { if (!inSeq.has(id)) inSeq.set(id, []); inSeq.get(id).push(i + 1); });
    for (const wp of project.waypoints) {
      seen.add(wp.id);
      let rec = this.markers.get(wp.id);
      if (!rec) {
        const el = document.createElement('div');
        el.className = 'wp-marker';
        el.innerHTML = '<span class="wp-dot"><span class="wp-num"></span></span><span class="wp-label"></span><span class="wp-seqpos"></span>';
        const marker = new maplibregl.Marker({ element: el, draggable: true, anchor: 'center' }).setLngLat([wp.lon, wp.lat]).addTo(this.map);
        el.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (Date.now() - this.lastDragEnd < 250) return;
          this.emit('markerclick', { id: rec.id, shift: ev.shiftKey, ctrl: ev.ctrlKey || ev.metaKey });
        });
        el.addEventListener('dblclick', (ev) => { ev.stopPropagation(); this.emit('markerdblclick', { id: rec.id }); });
        marker.on('dragend', () => {
          this.lastDragEnd = Date.now();
          const ll = marker.getLngLat();
          this.emit('markerdrag', { id: rec.id, lat: ll.lat, lon: ll.lng });
        });
        rec = { id: wp.id, marker, el };
        this.markers.set(wp.id, rec);
      }
      const ll = rec.marker.getLngLat();
      if (Math.abs(ll.lat - wp.lat) > 1e-10 || Math.abs(ll.lng - wp.lon) > 1e-10) rec.marker.setLngLat([wp.lon, wp.lat]);
      rec.el.querySelector('.wp-num').textContent = wp.num;
      const label = rec.el.querySelector('.wp-label');
      label.textContent = showLabels ? wp.name : '';
      label.style.display = showLabels && wp.name ? '' : 'none';
      const pos = inSeq.get(wp.id);
      const posEl = rec.el.querySelector('.wp-seqpos');
      posEl.textContent = pos ? pos.join(',') : '';
      posEl.style.display = pos ? '' : 'none';
      if (pos && activeSeq) posEl.style.background = activeSeq.color;
      rec.el.classList.toggle('selected', selected.has(wp.id));
      rec.el.classList.toggle('in-seq', !!pos);
      rec.el.title = `#${wp.num} ${wp.name}${wp.desc ? '\n' + wp.desc : ''}`;
    }
    for (const [id, rec] of this.markers) {
      if (!seen.has(id)) { rec.marker.remove(); this.markers.delete(id); }
    }
  }

  flyTo(lat, lon, zoom) {
    this.map.flyTo({ center: [lon, lat], zoom: zoom ?? Math.max(this.map.getZoom(), 14), speed: 1.6 });
  }

  fitPoints(points) {
    if (!points.length) return;
    if (points.length === 1) return this.flyTo(points[0].lat, points[0].lon);
    const b = new maplibregl.LngLatBounds();
    for (const p of points) b.extend([p.lon, p.lat]);
    this.map.fitBounds(b, { padding: 60, maxZoom: 15, duration: 600 });
  }

  bounds() {
    const b = this.map.getBounds();
    return [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
  }

  setCursor(mode) {
    this.map.getCanvas().style.cursor = mode === 'pan' ? '' : 'crosshair';
  }
}

export { maplibregl };
