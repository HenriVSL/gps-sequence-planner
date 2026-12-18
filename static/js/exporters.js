// Export: Garmin-compatible GPX 1.1 and template-based text with regex post-processing.
// Pure functions (no DOM) so they can be unit-tested in Node.
import { formatLatLon, formatAxis, dmsParts, toUTM, toMGRS, toTM35, distance, bearing, latBand } from './coords.js';

export const GARMIN_SYMBOLS = [
  'Flag, Blue', 'Flag, Green', 'Flag, Red', 'Pin, Blue', 'Pin, Green', 'Pin, Red',
  'Block, Blue', 'Block, Green', 'Block, Red', 'Navaid, Blue', 'Navaid, Green', 'Navaid, Red',
  'Waypoint', 'Trail Head', 'Summit', 'Scenic Area', 'Campground', 'Lodging', 'Parking Area',
  'Drinking Water', 'Water Source', 'Picnic Area', 'Restroom', 'Information', 'Danger Area',
  'Bridge', 'Building', 'Car', 'Crossing', 'Forest', 'Geocache', 'Hunting Area', 'Fishing Area',
  'Residence', 'Shelter', 'Restaurant', 'Shopping Center', 'Gas Station', 'Medical Facility',
];

export function unescapeTemplate(s) {
  return String(s ?? '').replace(/\\(n|t|r|\\)/g, (_, c) => ({ n: '\n', t: '\t', r: '\r', '\\': '\\' })[c]);
}

export function escapeXml(s) {
  return String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]);
}

function csvQuote(s) {
  s = String(s ?? '');
  return /[",;\t\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// ---------------------------------------------------------------- templates
/**
 * Field reference for templates. {field} or {field:spec|spec}.
 * Specs: number -> decimals (floats) / zero-pad width (integers) / max length (text)
 *        upper, lower, csv, xml, json, coordinate format ids (dd, dd_h, ddm, dms, ddmmss, ddmmss_plain, utm, mgrs, tm35),
 *        and fmt.precision e.g. {coord:ddm.4}
 */
export const WAYPOINT_FIELDS = [
  ['num', 'Waypoint number ({num:03} → 007)'],
  ['name', 'Name ({name:upper}, {name:14} truncates)'],
  ['desc', 'Description'],
  ['sym', 'Garmin symbol'],
  ['lat', 'Latitude, decimal ({lat:5}; {lat:ddm}, {lat:dms}, {lat:dd_h}, {lat:ddmmss} → N614039)'],
  ['lon', 'Longitude, decimal ({lon:5}; {lon:ddm} …, {lon:ddmmss} → E0242125, {lon:ddmmss_plain} → 0242125)'],
  ['lat_h', 'Latitude hemisphere letter: N or S'],
  ['lat_deg', 'Latitude degrees, 2 digits (61)'], ['lat_min', 'Latitude minutes, 2 digits (40)'], ['lat_sec', 'Latitude whole seconds, 2 digits (39)'],
  ['lon_h', 'Longitude hemisphere letter: E or W'],
  ['lon_deg', 'Longitude degrees, 3 digits (024; {lon_deg:2} would not shorten it)'], ['lon_min', 'Longitude minutes, 2 digits (21)'], ['lon_sec', 'Longitude whole seconds, 2 digits (25)'],
  ['coord', 'Coordinate in chosen format ({coord:mgrs}, {coord:ddm.4})'],
  ['utm_zone', 'UTM zone + band (35V)'], ['utm_e', 'UTM easting'], ['utm_n', 'UTM northing'],
  ['mgrs', 'MGRS'], ['tm35_n', 'ETRS-TM35FIN northing'], ['tm35_e', 'ETRS-TM35FIN easting'],
  ['index', 'Running index in this export (1, 2, 3…)'], ['count', 'Total records in this export'],
];
export const SEQ_FIELDS = [
  ['seq_name', 'Sequence name'], ['seq_index', 'Sequence position (1, 2…)'],
  ['seq_count', 'Number of points in the sequence'], ['length_km', 'Total length km ({length_km:1})'],
  ['length_m', 'Total length m'], ['items', 'The rendered item list (joined with the item separator)'],
];
export const ITEM_FIELDS = [
  ['ref', 'Reference: waypoint number, name or coordinate (per "Reference by")'],
  ['n', 'Position in sequence (1, 2…)'], ['leg_m', 'Distance from previous point, m'],
  ['leg_km', 'Distance from previous point, km'], ['bearing', 'Bearing from previous point, °'],
  ['cum_km', 'Cumulative distance, km'], ['…', 'plus every waypoint field (num, name, coord, lat …)'],
];

function applySpec(value, spec, kind) {
  if (!spec) return value;
  let out = value;
  for (const part of spec.split('|')) {
    const p = part.trim();
    if (!p) continue;
    if (/^\d+$/.test(p)) {
      if (kind === 'int') out = String(out).padStart(+p, '0');
      else if (kind === 'float') out = Number(out).toFixed(+p);
      else out = String(out).slice(0, +p);
    } else if (p === 'upper') out = String(out).toUpperCase();
    else if (p === 'lower') out = String(out).toLowerCase();
    else if (p === 'csv') out = csvQuote(out);
    else if (p === 'xml') out = escapeXml(out);
    else if (p === 'json') out = JSON.stringify(String(out));
    else if (p === 'trim') out = String(out).trim();
    else if (p === 'nospace') out = String(out).replace(/\s+/g, '_');
  }
  return out;
}

const AXIS_FORMATS = new Set(['dd_h', 'ddm', 'dms', 'ddmmss', 'ddmmss_plain']);
const COORD_FORMATS = new Set(['dd', 'dd_h', 'ddm', 'dms', 'ddmmss', 'ddmmss_plain', 'utm', 'mgrs', 'tm35']);

function splitFmt(spec) {
  // "ddm.4|upper" -> {fmt:'ddm', prec:4, rest:'upper'}
  const [first, ...rest] = (spec || '').split('|');
  const m = first.match(/^([a-z_0-9]+?)(?:\.(\d+))?$/);
  if (m && COORD_FORMATS.has(m[1])) return { fmt: m[1], prec: m[2] !== undefined ? +m[2] : undefined, rest: rest.join('|') };
  return { fmt: null, prec: undefined, rest: spec };
}

/** Resolve a waypoint field. Returns undefined for unknown fields. */
export function waypointField(wp, key, spec, opts) {
  const { coordFormat = 'dd', precision, utmZone } = opts || {};
  switch (key) {
    case 'num': return applySpec(wp.num ?? '', spec, 'int');
    case 'name': return applySpec(wp.name ?? '', spec, 'text');
    case 'desc': return applySpec(wp.desc ?? '', spec, 'text');
    case 'sym': return applySpec(wp.sym ?? '', spec, 'text');
    case 'id': return applySpec(wp.id ?? '', spec, 'text');
    case 'lat': case 'lon': {
      const v = key === 'lat' ? wp.lat : wp.lon;
      const f = splitFmt(spec);
      if (f.fmt && AXIS_FORMATS.has(f.fmt)) return applySpec(formatAxis(v, key, f.fmt, f.prec), f.rest, 'text');
      if (!spec) return v.toFixed(6);
      return applySpec(v, spec, 'float');
    }
    case 'coord': {
      const f = splitFmt(spec);
      const fmt = f.fmt || coordFormat;
      const prec = f.fmt ? f.prec : precision;
      return applySpec(formatLatLon(wp.lat, wp.lon, fmt, { precision: prec, utmZone }), f.rest, 'text');
    }
    case 'utm_zone': { const u = toUTM(wp.lat, wp.lon, utmZone); return applySpec(`${u.zone}${u.band || ''}`, spec, 'text'); }
    case 'utm_e': return applySpec(Math.round(toUTM(wp.lat, wp.lon, utmZone).E), spec, 'int');
    case 'utm_n': return applySpec(Math.round(toUTM(wp.lat, wp.lon, utmZone).N), spec, 'int');
    case 'mgrs': return applySpec(toMGRS(wp.lat, wp.lon), spec, 'text');
    case 'tm35_n': return applySpec(Math.round(toTM35(wp.lat, wp.lon).N), spec, 'int');
    case 'tm35_e': return applySpec(Math.round(toTM35(wp.lat, wp.lon).E), spec, 'int');
    case 'band': return latBand(wp.lat);
    case 'lat_h': case 'lat_deg': case 'lat_min': case 'lat_sec':
    case 'lon_h': case 'lon_deg': case 'lon_min': case 'lon_sec': {
      // Same rounding as the packed format, so the parts always agree with {coord:ddmmss}.
      const [axis, part] = key.split('_');
      const p = dmsParts(axis === 'lat' ? wp.lat : wp.lon, axis);
      return applySpec(p[part === 'h' ? 'h' : part], spec, 'text');
    }
    default: return undefined;
  }
}

export function renderTemplate(tpl, resolve) {
  return String(tpl ?? '').replace(/\{\{|\}\}|\{([a-z_]+)(?::([^{}]*))?\}/gi, (m, key, spec) => {
    if (m === '{{') return '{';
    if (m === '}}') return '}';
    const v = resolve(key.toLowerCase(), spec);
    return v === undefined || v === null ? m : String(v);
  });
}

// ---------------------------------------------------------------- regex rules
/** rules: [{find, replace, flags, enabled}] applied in order to the whole text. */
export function applyRegexRules(text, rules) {
  let out = text;
  for (const r of rules || []) {
    if (!r || r.enabled === false || !r.find) continue;
    let flags = (r.flags ?? 'gm').replace(/[^dgimsuy]/g, '');
    flags = [...new Set(flags)].join('');
    let re;
    try {
      re = new RegExp(r.find, flags);
    } catch (e) {
      throw new Error(`Regex /${r.find}/${flags}: ${e.message}`);
    }
    out = out.replace(re, unescapeTemplate(r.replace ?? ''));
  }
  return out;
}

export function filterWaypoints(waypoints, filterRegex) {
  if (!filterRegex) return waypoints;
  let re;
  try { re = new RegExp(filterRegex, 'i'); } catch (e) { throw new Error(`Filter regex: ${e.message}`); }
  return waypoints.filter((w) => re.test(w.name || '') || re.test(String(w.num)) || re.test(w.desc || ''));
}

// ---------------------------------------------------------------- text exports
export const DEFAULT_WP_TEXT = {
  header: '',
  template: '{num}\\t{name}\\t{coord}',
  separator: '\\n',
  footer: '',
  coordFormat: null, // null -> use app's display format
  rules: [],
  filter: '',
};

export const DEFAULT_SEQ_TEXT = {
  refMode: 'num', // num | name | coord
  header: '',
  seqTemplate: '{seq_name}: {items}',
  itemTemplate: '{ref}',
  itemSeparator: ', ',
  seqSeparator: '\\n',
  footer: '',
  coordFormat: null,
  rules: [],
};

export const WP_TEXT_PRESETS = {
  'Plain (num, name, coordinate)': { ...DEFAULT_WP_TEXT },
  'CSV': { ...DEFAULT_WP_TEXT, header: 'num,name,lat,lon,description\\n', template: '{num},{name:csv},{lat:6},{lon:6},{desc:csv}' },
  'Semicolon CSV (Excel FI)': { ...DEFAULT_WP_TEXT, header: 'nro;nimi;lat;lon;kuvaus\\n', template: '{num};{name:csv};{lat:6};{lon:6};{desc:csv}', rules: [{ find: '(\\d)\\.(\\d)', replace: '$1,$2', flags: 'g' }] },
  'Garmin style (N60° 10.191\')': { ...DEFAULT_WP_TEXT, template: '{num:03} {name} {coord:ddm}' },
  'ETRS-TM35FIN': { ...DEFAULT_WP_TEXT, header: 'num\\tname\\tN\\tE\\n', template: '{num}\\t{name}\\t{tm35_n}\\t{tm35_e}' },
  'MGRS': { ...DEFAULT_WP_TEXT, template: '{num} {name}: {mgrs}' },
  'Packed NDDMMSS EDDDMMSS': { ...DEFAULT_WP_TEXT, template: '{num}\\t{name}\\t{coord:ddmmss}' },
  'Packed DDMMSS DDDMMSS (digits only)': { ...DEFAULT_WP_TEXT, template: '{num}\\t{name}\\t{coord:ddmmss_plain}' },
  'DMS parts in columns': { ...DEFAULT_WP_TEXT, header: 'num;name;lat_h;lat_deg;lat_min;lat_sec;lon_h;lon_deg;lon_min;lon_sec\\n', template: '{num};{name:csv};{lat_h};{lat_deg};{lat_min};{lat_sec};{lon_h};{lon_deg};{lon_min};{lon_sec}' },
  'JSON lines': { ...DEFAULT_WP_TEXT, template: '{{"num": {num}, "name": {name:json}, "lat": {lat:6}, "lon": {lon:6}}}' },
  'Markdown table': { ...DEFAULT_WP_TEXT, header: '| # | Name | Coordinate |\\n|---|---|---|\\n', template: '| {num} | {name} | {coord} |' },
};

export const SEQ_TEXT_PRESETS = {
  'One line per sequence (numbers)': { ...DEFAULT_SEQ_TEXT },
  'One line per sequence (names)': { ...DEFAULT_SEQ_TEXT, refMode: 'name', itemSeparator: ' → ' },
  'Itemized with legs': {
    ...DEFAULT_SEQ_TEXT, seqTemplate: '{seq_name} ({length_km:2} km)\\n{items}', itemTemplate: '  {n}. #{num} {name}  {coord}  {leg_km:2} km @ {bearing}°',
    itemSeparator: '\\n', seqSeparator: '\\n\\n',
  },
  'Coordinates only': { ...DEFAULT_SEQ_TEXT, refMode: 'coord', seqTemplate: '# {seq_name}\\n{items}', itemSeparator: '\\n', seqSeparator: '\\n\\n' },
  'CSV (sequence,position,num)': { ...DEFAULT_SEQ_TEXT, header: 'sequence,position,num,name,lat,lon\\n', seqTemplate: '{items}', itemTemplate: '{seq_name:csv},{n},{num},{name:csv},{lat:6},{lon:6}', itemSeparator: '\\n', seqSeparator: '\\n' },
};

export function waypointsText(waypoints, cfg, appOpts = {}) {
  const c = { ...DEFAULT_WP_TEXT, ...cfg };
  const opts = { ...appOpts, coordFormat: c.coordFormat || appOpts.coordFormat || 'dd' };
  const list = filterWaypoints(waypoints, c.filter);
  const recs = list.map((wp, i) => renderTemplate(unescapeTemplate(c.template), (k, spec) => {
    if (k === 'index') return applySpec(i + 1, spec, 'int');
    if (k === 'count') return list.length;
    return waypointField(wp, k, spec, opts);
  }));
  const ctx = (k) => (k === 'count' ? list.length : undefined);
  const text = renderTemplate(unescapeTemplate(c.header), ctx) + recs.join(unescapeTemplate(c.separator)) + renderTemplate(unescapeTemplate(c.footer), ctx);
  return applyRegexRules(text, c.rules);
}

export function sequenceStats(seq, wpById) {
  const pts = seq.items.map((id) => wpById.get(id)).filter(Boolean);
  const legs = [];
  let total = 0;
  for (let i = 0; i < pts.length; i++) {
    if (i === 0) { legs.push({ m: 0, bearing: null, cum: 0 }); continue; }
    const a = pts[i - 1], b = pts[i];
    const m = distance(a.lat, a.lon, b.lat, b.lon);
    total += m;
    legs.push({ m, bearing: bearing(a.lat, a.lon, b.lat, b.lon), cum: total });
  }
  return { pts, legs, total };
}

export function sequencesText(sequences, waypoints, cfg, appOpts = {}) {
  const c = { ...DEFAULT_SEQ_TEXT, ...cfg };
  const opts = { ...appOpts, coordFormat: c.coordFormat || appOpts.coordFormat || 'dd' };
  const wpById = new Map(waypoints.map((w) => [w.id, w]));
  const blocks = sequences.map((seq, si) => {
    const { pts, legs, total } = sequenceStats(seq, wpById);
    const seqField = (k, spec) => {
      switch (k) {
        case 'seq_name': return applySpec(seq.name ?? '', spec, 'text');
        case 'seq_index': return applySpec(si + 1, spec, 'int');
        case 'seq_count': return pts.length;
        case 'length_km': return applySpec(total / 1000, spec || '2', 'float');
        case 'length_m': return Math.round(total);
        default: return undefined;
      }
    };
    const items = pts.map((wp, i) => renderTemplate(unescapeTemplate(c.itemTemplate), (k, spec) => {
      switch (k) {
        case 'ref':
          if (c.refMode === 'name') return applySpec(wp.name ?? '', spec, 'text');
          if (c.refMode === 'coord') return waypointField(wp, 'coord', spec, opts);
          return applySpec(wp.num ?? '', spec, 'int');
        case 'n': return applySpec(i + 1, spec, 'int');
        case 'leg_m': return Math.round(legs[i].m);
        case 'leg_km': return applySpec(legs[i].m / 1000, spec || '2', 'float');
        case 'cum_km': return applySpec(legs[i].cum / 1000, spec || '2', 'float');
        case 'bearing': return legs[i].bearing === null ? '' : applySpec(legs[i].bearing, spec || '0', 'float');
        default: {
          const s = seqField(k, spec);
          return s !== undefined ? s : waypointField(wp, k, spec, opts);
        }
      }
    }));
    const joined = items.join(unescapeTemplate(c.itemSeparator));
    return renderTemplate(unescapeTemplate(c.seqTemplate), (k, spec) => (k === 'items' ? joined : seqField(k, spec)));
  });
  const text = unescapeTemplate(c.header) + blocks.join(unescapeTemplate(c.seqSeparator)) + unescapeTemplate(c.footer);
  return applyRegexRules(text, c.rules);
}

// ---------------------------------------------------------------- GPX (Garmin)
export function gpxName(wp, nameMode) {
  if (nameMode === 'num') return String(wp.num);
  if (nameMode === 'num_name') return `${String(wp.num).padStart(3, '0')} ${wp.name || ''}`.trim();
  return wp.name || String(wp.num);
}

function gpxHeader(creator, name) {
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  return '<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n' +
    `<gpx xmlns="http://www.topografix.com/GPX/1/1" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" version="1.1" creator="${escapeXml(creator)}" ` +
    'xsi:schemaLocation="http://www.topografix.com/GPX/1/1 http://www.topografix.com/GPX/1/1/gpx.xsd">\n' +
    `  <metadata>\n    <name>${escapeXml(name)}</name>\n    <time>${now}</time>\n  </metadata>\n`;
}

function wptXml(tag, wp, nameMode, indent) {
  const lines = [`${indent}<${tag} lat="${wp.lat.toFixed(7)}" lon="${wp.lon.toFixed(7)}">`];
  lines.push(`${indent}  <name>${escapeXml(gpxName(wp, nameMode))}</name>`);
  if (wp.desc) lines.push(`${indent}  <cmt>${escapeXml(wp.desc)}</cmt>`, `${indent}  <desc>${escapeXml(wp.desc)}</desc>`);
  if (wp.sym) lines.push(`${indent}  <sym>${escapeXml(wp.sym)}</sym>`);
  lines.push(`${indent}</${tag}>`);
  return lines.join('\n');
}

export function waypointsGPX(waypoints, { nameMode = 'name', creator = 'GPS Sequence Planner', title = 'Waypoints' } = {}) {
  return gpxHeader(creator, title) + waypoints.map((w) => wptXml('wpt', w, nameMode, '  ')).join('\n') + (waypoints.length ? '\n' : '') + '</gpx>\n';
}

export function sequencesGPX(sequences, waypoints, { as = 'route', nameMode = 'name', creator = 'GPS Sequence Planner', title = 'Sequences', includeWaypoints = false } = {}) {
  const wpById = new Map(waypoints.map((w) => [w.id, w]));
  const parts = [];
  if (includeWaypoints) {
    const used = new Set(sequences.flatMap((s) => s.items));
    for (const w of waypoints) if (used.has(w.id)) parts.push(wptXml('wpt', w, nameMode, '  '));
  }
  for (const seq of sequences) {
    const pts = seq.items.map((id) => wpById.get(id)).filter(Boolean);
    if (as === 'track') {
      parts.push(`  <trk>\n    <name>${escapeXml(seq.name)}</name>\n    <trkseg>\n` +
        pts.map((w) => `      <trkpt lat="${w.lat.toFixed(7)}" lon="${w.lon.toFixed(7)}"><name>${escapeXml(gpxName(w, nameMode))}</name></trkpt>`).join('\n') +
        '\n    </trkseg>\n  </trk>');
    } else {
      parts.push(`  <rte>\n    <name>${escapeXml(seq.name)}</name>\n` + pts.map((w) => wptXml('rtept', w, nameMode, '    ')).join('\n') + '\n  </rte>');
    }
  }
  return gpxHeader(creator, title) + parts.join('\n') + (parts.length ? '\n' : '') + '</gpx>\n';
}
