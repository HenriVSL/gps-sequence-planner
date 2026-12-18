// Import: GPX, free text (auto-detect), regex with named groups, sequence reference lists.
import { parseCoordinate } from './coords.js';

/** Parse GPX text (browser DOMParser). */
export function parseGPX(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('Not valid XML/GPX');
  const kid = (el, name) => {
    for (const c of el.children) if (c.localName === name) return c.textContent.trim();
    return '';
  };
  const pt = (el) => ({
    lat: parseFloat(el.getAttribute('lat')), lon: parseFloat(el.getAttribute('lon')),
    name: kid(el, 'name'), desc: kid(el, 'desc') || kid(el, 'cmt'), sym: kid(el, 'sym'),
  });
  const valid = (p) => Number.isFinite(p.lat) && Number.isFinite(p.lon);
  const all = (name) => [...doc.getElementsByTagNameNS('*', name)];
  const waypoints = all('wpt').map(pt).filter(valid);
  const routes = all('rte').map((r) => ({ name: kid(r, 'name'), points: [...r.children].filter((c) => c.localName === 'rtept').map(pt).filter(valid) }));
  const tracks = all('trk').map((t) => ({ name: kid(t, 'name'), points: [...t.getElementsByTagNameNS('*', 'trkpt')].map(pt).filter(valid) }));
  return { waypoints, routes, tracks };
}

/**
 * Auto mode: every line that contains a recognisable coordinate becomes a waypoint.
 * Text before the coordinate becomes the name; a leading integer becomes the number.
 */
export function parseTextAuto(text) {
  const out = [];
  const lines = String(text).split(/\r?\n/);
  lines.forEach((raw, lineNo) => {
    const line = raw.trim();
    if (!line) return;
    const cells = line.split(/\t|;(?=\s*\S)|\s{2,}/).map((s) => s.trim()).filter(Boolean);
    // 1) the whole line, 2) cell combinations, 3) strip words from the left / right
    const tries = [];
    tries.push({ coord: line, rest: '' });
    for (let i = 0; i < cells.length; i++) {
      tries.push({ coord: cells[i], rest: [...cells.slice(0, i), ...cells.slice(i + 1)].join(' ') });
      if (i + 1 < cells.length) tries.push({ coord: `${cells[i]} ; ${cells[i + 1]}`, rest: [...cells.slice(0, i), ...cells.slice(i + 2)].join(' ') });
    }
    const words = line.split(/\s+/);
    for (let a = 0; a < Math.min(words.length, 8); a++) {
      for (let b = words.length; b > a + 1 && words.length - b < 4; b--) {
        tries.push({ coord: words.slice(a, b).join(' '), rest: [...words.slice(0, a), ...words.slice(b)].join(' ') });
      }
    }
    for (const t of tries) {
      const p = parseCoordinate(t.coord);
      if (p && !p.error) {
        let rest = t.rest.replace(/^[\s,;:|.-]+|[\s,;:|-]+$/g, '');
        let num;
        const m = rest.match(/^#?(\d{1,6})(?:[\s,;:.)\]-]+|$)(.*)$/);
        if (m) { num = +m[1]; rest = m[2].trim(); }
        out.push({ line: lineNo + 1, lat: p.lat, lon: p.lon, num, name: rest, format: p.format });
        return;
      }
    }
    out.push({ line: lineNo + 1, error: 'no coordinate found', text: line });
  });
  return out;
}

// One axis from separate named groups: lat_h / lat_deg / lat_min / lat_sec (same names as the
// export template fields). Minutes and seconds may be missing or decimal; decimal commas are OK.
function axisFromParts(g, axis) {
  const num = (k) => (g[`${axis}_${k}`] === undefined || g[`${axis}_${k}`] === '' ? 0 : parseFloat(g[`${axis}_${k}`].replace(',', '.')));
  const d = num('deg'), m = num('min'), s = num('sec');
  if (![d, m, s].every(Number.isFinite) || m >= 60 || s >= 60) return NaN;
  const h = (g[`${axis}_h`] || '').trim().toUpperCase();
  const neg = h === 'S' || h === 'W' || String(g[`${axis}_deg`]).trim().startsWith('-');
  const v = Math.abs(d) + m / 60 + s / 3600;
  return neg ? -v : v;
}

/**
 * Regex mode. Named groups: lat + lon, or coord, or the parts lat_h lat_deg lat_min lat_sec
 * lon_h lon_deg lon_min lon_sec; optional name, num, desc, sym.
 * Example: ^(?<num>\d+)\s+(?<name>.+?)\s+(?<lat>[\d.]+)\s+(?<lon>[\d.]+)$
 */
export function parseTextRegex(text, pattern, flags = 'gm') {
  let re;
  const f = [...new Set(((flags || '') + 'g').replace(/[^gimsuy]/g, ''))].join('');
  try { re = new RegExp(pattern, f); } catch (e) { throw new Error(e.message); }
  const out = [];
  for (const m of String(text).matchAll(re)) {
    if (m[0] === '') { continue; }
    const g = m.groups || {};
    const line = String(text).slice(0, m.index).split('\n').length;
    let p = null;
    if (g.coord !== undefined) p = parseCoordinate(g.coord);
    else if (g.lat_deg !== undefined && g.lon_deg !== undefined) {
      const lat = axisFromParts(g, 'lat'), lon = axisFromParts(g, 'lon');
      p = Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon, format: 'dms' } : null;
    }
    else if (g.lat !== undefined && g.lon !== undefined) p = parseCoordinate(`${g.lat} ; ${g.lon}`);
    else if (m.length >= 3 && !m.groups) p = parseCoordinate(`${m[1]} ; ${m[2]}`);
    if (!p || p.error) {
      out.push({ line, error: p?.error || 'could not parse coordinate', text: m[0] });
      continue;
    }
    const num = g.num !== undefined && /^\d+$/.test(g.num.trim()) ? +g.num.trim() : undefined;
    out.push({ line, lat: p.lat, lon: p.lon, num, name: (g.name || '').trim(), desc: (g.desc || '').trim(), sym: (g.sym || '').trim(), format: p.format });
  }
  return out;
}

/**
 * "1, 4, 7, 2" or "Start -> Lake -> 7" or one per line. Resolves by number, then by name.
 * Returns {ids, missing}.
 */
export function parseSequenceRefs(text, waypoints, prefer = 'num') {
  const byNum = new Map(waypoints.map((w) => [String(w.num), w]));
  const byName = new Map(waypoints.map((w) => [(w.name || '').trim().toLowerCase(), w]));
  const tokens = String(text).split(/\r?\n|,|;|->|→|\t/).map((s) => s.trim()).filter(Boolean);
  const ids = [], missing = [];
  for (const tok of tokens) {
    const t = tok.replace(/^#/, '');
    let wp;
    if (prefer === 'name') wp = byName.get(t.toLowerCase()) || byNum.get(t);
    else wp = byNum.get(t) || byName.get(t.toLowerCase());
    if (wp) ids.push(wp.id); else missing.push(tok);
  }
  return { ids, missing };
}
