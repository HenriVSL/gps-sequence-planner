// Coordinate formatting, parsing and grid conversions.
// Pure functions, no DOM: usable from the browser and from Node tests.
//
// Formats: dd, dd_h, ddm, dms, ddmmss, ddmmss_plain, utm, mgrs, tm35 (ETRS-TM35FIN)

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;

export const ELLIPSOIDS = {
  WGS84: { a: 6378137, f: 1 / 298.257223563 },
  GRS80: { a: 6378137, f: 1 / 298.257222101 },
};

export const FORMATS = [
  { id: 'dd', label: 'Decimal degrees (60.16986, 24.93838)' },
  { id: 'dd_h', label: 'Decimal degrees with N/E (N60.16986° E24.93838°)' },
  { id: 'ddm', label: "Degrees, decimal minutes (N60° 10.191' E24° 56.303')" },
  { id: 'dms', label: 'Degrees, minutes, seconds (N60° 10\' 11.5" E24° 56\' 18.2")' },
  { id: 'ddmmss', label: 'Packed NDDMMSS EDDDMMSS (N614039 E0242125)' },
  { id: 'ddmmss_plain', label: 'Packed DDMMSS DDDMMSS, digits only (614039 0242125)' },
  { id: 'utm', label: 'UTM (35V 385123 6672345)' },
  { id: 'mgrs', label: 'MGRS (35VLG 85123 72345)' },
  { id: 'tm35', label: 'ETRS-TM35FIN (N 6672345 E 385123)' },
];

export const DEFAULT_PRECISION = { dd: 6, dd_h: 6, ddm: 3, dms: 1, ddmmss: 0, ddmmss_plain: 0, utm: 0, mgrs: 5, tm35: 0 };

// ---------------------------------------------------------------- Transverse Mercator
// Krüger series (Karney 2011), 3rd order in n: sub-millimetre within UTM zones.
function tmParams(ell) {
  const { a, f } = ELLIPSOIDS[ell];
  const n = f / (2 - f);
  const n2 = n * n, n3 = n2 * n;
  const A = (a / (1 + n)) * (1 + n2 / 4 + (n2 * n2) / 64);
  const e = Math.sqrt(f * (2 - f));
  return {
    A, e,
    alpha: [n / 2 - (2 / 3) * n2 + (5 / 16) * n3, (13 / 48) * n2 - (3 / 5) * n3, (61 / 240) * n3],
    beta: [n / 2 - (2 / 3) * n2 + (37 / 96) * n3, (1 / 48) * n2 + (1 / 15) * n3, (17 / 480) * n3],
    delta: [2 * n - (2 / 3) * n2 - 2 * n3, (7 / 3) * n2 - (8 / 5) * n3, (56 / 15) * n3],
  };
}
const TM = { WGS84: tmParams('WGS84'), GRS80: tmParams('GRS80') };

export function tmForward(lat, lon, lon0, { k0 = 0.9996, E0 = 500000, N0 = 0, ell = 'WGS84' } = {}) {
  const p = TM[ell];
  const phi = lat * D2R, dl = (lon - lon0) * D2R;
  const s = Math.sin(phi);
  const t = Math.sinh(Math.atanh(s) - p.e * Math.atanh(p.e * s));
  const xi1 = Math.atan2(t, Math.cos(dl));
  const eta1 = Math.atanh(Math.sin(dl) / Math.sqrt(1 + t * t));
  let xi = xi1, eta = eta1;
  for (let j = 1; j <= 3; j++) {
    const a = p.alpha[j - 1];
    xi += a * Math.sin(2 * j * xi1) * Math.cosh(2 * j * eta1);
    eta += a * Math.cos(2 * j * xi1) * Math.sinh(2 * j * eta1);
  }
  return { E: E0 + k0 * p.A * eta, N: N0 + k0 * p.A * xi };
}

export function tmInverse(E, N, lon0, { k0 = 0.9996, E0 = 500000, N0 = 0, ell = 'WGS84' } = {}) {
  const p = TM[ell];
  const xi = (N - N0) / (k0 * p.A), eta = (E - E0) / (k0 * p.A);
  let xi1 = xi, eta1 = eta;
  for (let j = 1; j <= 3; j++) {
    const b = p.beta[j - 1];
    xi1 -= b * Math.sin(2 * j * xi) * Math.cosh(2 * j * eta);
    eta1 -= b * Math.cos(2 * j * xi) * Math.sinh(2 * j * eta);
  }
  const chi = Math.asin(Math.sin(xi1) / Math.cosh(eta1));
  let phi = chi;
  for (let j = 1; j <= 3; j++) phi += p.delta[j - 1] * Math.sin(2 * j * chi);
  const lon = lon0 + Math.atan2(Math.sinh(eta1), Math.cos(xi1)) * R2D;
  return { lat: phi * R2D, lon };
}

// ---------------------------------------------------------------- UTM
const BANDS = 'CDEFGHJKLMNPQRSTUVWXX';

export function utmZoneFor(lat, lon) {
  let zone = Math.floor((((lon + 180) % 360) + 360) % 360 / 6) + 1;
  if (lat >= 56 && lat < 64 && lon >= 3 && lon < 12) zone = 32; // Norway
  if (lat >= 72 && lat < 84) { // Svalbard
    if (lon >= 0 && lon < 9) zone = 31;
    else if (lon >= 9 && lon < 21) zone = 33;
    else if (lon >= 21 && lon < 33) zone = 35;
    else if (lon >= 33 && lon < 42) zone = 37;
  }
  return zone;
}

export function latBand(lat) {
  if (lat < -80 || lat > 84) return null;
  return BANDS[Math.min(Math.floor((lat + 80) / 8), 20)];
}

export function toUTM(lat, lon, forcedZone) {
  const zone = forcedZone || utmZoneFor(lat, lon);
  const lon0 = (zone - 1) * 6 - 180 + 3;
  const { E, N } = tmForward(lat, lon, lon0, { N0: lat < 0 ? 10000000 : 0 });
  return { zone, band: latBand(lat), hemi: lat < 0 ? 'S' : 'N', E, N };
}

export function fromUTM(zone, hemi, E, N) {
  const lon0 = (zone - 1) * 6 - 180 + 3;
  return tmInverse(E, N, lon0, { N0: hemi === 'S' ? 10000000 : 0 });
}

// ---------------------------------------------------------------- ETRS-TM35FIN
export function toTM35(lat, lon) {
  return tmForward(lat, lon, 27, { ell: 'GRS80' });
}
export function fromTM35(N, E) {
  return tmInverse(E, N, 27, { ell: 'GRS80' });
}

// ---------------------------------------------------------------- MGRS
const COL_SETS = ['ABCDEFGH', 'JKLMNPQR', 'STUVWXYZ'];
const ROWS = 'ABCDEFGHJKLMNPQRSTUV';

export function toMGRS(lat, lon, digits = 5, spaced = true) {
  if (lat < -80 || lat > 84) return 'n/a (polar)';
  const u = toUTM(lat, lon);
  const set = ((u.zone - 1) % 3);
  const col = COL_SETS[set][Math.floor(u.E / 100000) - 1];
  const rowOffset = u.zone % 2 === 0 ? 5 : 0;
  const row = ROWS[(Math.floor(u.N / 100000) + rowOffset) % 20];
  const div = Math.pow(10, 5 - digits);
  const e = Math.floor((u.E % 100000) / div).toString().padStart(digits, '0');
  const n = Math.floor((u.N % 100000) / div).toString().padStart(digits, '0');
  if (!spaced) return `${u.zone}${u.band}${col}${row}${digits ? e + n : ''}`;
  return `${u.zone}${u.band}${col}${row}${digits ? ` ${e} ${n}` : ''}`;
}

export function fromMGRS(str) {
  const s = str.toUpperCase().replace(/\s+/g, '');
  const m = s.match(/^(\d{1,2})([C-HJ-NP-X])([A-HJ-NP-Z])([A-HJ-NP-V])(\d*)$/);
  if (!m) return null;
  const zone = +m[1], band = m[2], colL = m[3], rowL = m[4], dig = m[5];
  if (zone < 1 || zone > 60 || dig.length % 2) return null;
  const set = (zone - 1) % 3;
  const colIdx = COL_SETS[set].indexOf(colL);
  if (colIdx < 0) return null;
  const rowOffset = zone % 2 === 0 ? 5 : 0;
  const rowIdx = (ROWS.indexOf(rowL) - rowOffset + 20) % 20;
  const half = dig.length / 2;
  const scale = Math.pow(10, 5 - half);
  // centre of the precision square
  const de = half ? +dig.slice(0, half) * scale + scale / 2 : 50000;
  const dn = half ? +dig.slice(half) * scale + scale / 2 : 50000;
  const E = (colIdx + 1) * 100000 + de;
  let N = rowIdx * 100000 + dn;
  const hemi = band < 'N' ? 'S' : 'N';
  const bandLat = BANDS.indexOf(band) * 8 - 80;
  const lon0 = (zone - 1) * 6 - 180 + 3;
  const minN = tmForward(bandLat, lon0, lon0, { N0: hemi === 'S' ? 10000000 : 0 }).N;
  while (N < minN - 1) N += 2000000;
  return { ...fromUTM(zone, hemi, E, N), zone, hemi };
}

// ---------------------------------------------------------------- formatting
function splitAngle(value, parts, decimals) {
  // returns [deg, min?, sec?] with proper carry after rounding
  const abs = Math.abs(value);
  if (parts === 1) return [abs.toFixed(decimals)];
  const unit = parts === 2 ? 60 : 3600;
  const scale = Math.pow(10, decimals);
  const total = Math.round(abs * unit * scale); // in smallest units
  const perDeg = unit * scale;
  const deg = Math.floor(total / perDeg);
  let rem = total - deg * perDeg;
  if (parts === 2) return [String(deg), (rem / scale).toFixed(decimals)];
  const perMin = 60 * scale;
  const min = Math.floor(rem / perMin);
  rem -= min * perMin;
  return [String(deg), String(min), (rem / scale).toFixed(decimals)];
}

function pad2(s) {
  const [i, f] = String(s).split('.');
  return i.padStart(2, '0') + (f !== undefined ? '.' + f : '');
}

/**
 * Degrees / minutes / seconds of one axis as zero-padded strings, rounded to whole seconds
 * (or `prec` decimals) with carry: {h: 'N', deg: '61', min: '40', sec: '39'} for latitude,
 * {h: 'E', deg: '024', min: '21', sec: '25'} for longitude (3-digit degrees).
 */
export function dmsParts(value, axis, prec = 0) {
  const a = splitAngle(value, 3, prec);
  return {
    h: axis === 'lat' ? (value < 0 ? 'S' : 'N') : (value < 0 ? 'W' : 'E'),
    deg: a[0].padStart(axis === 'lat' ? 2 : 3, '0'),
    min: a[1].padStart(2, '0'),
    sec: pad2(a[2]),
  };
}

// Packed DDMMSS / DDDMMSS. With letters: N614039 E0242125. Digits only: 614039 0242125,
// south / west then get a leading minus sign. precision > 0 adds decimals to the seconds.
function packedAxis(value, axis, prec, letters = true) {
  const p = dmsParts(value, axis, prec);
  return (letters ? p.h : value < 0 ? '-' : '') + p.deg + p.min + p.sec;
}

export function formatLatLon(lat, lon, fmt = 'dd', opts = {}) {
  const prec = opts.precision ?? DEFAULT_PRECISION[fmt] ?? 6;
  const NS = lat < 0 ? 'S' : 'N';
  const EW = lon < 0 ? 'W' : 'E';
  switch (fmt) {
    case 'dd':
      return `${lat.toFixed(prec)}, ${lon.toFixed(prec)}`;
    case 'dd_h':
      return `${NS}${Math.abs(lat).toFixed(prec)}° ${EW}${Math.abs(lon).toFixed(prec)}°`;
    case 'ddm': {
      const a = splitAngle(lat, 2, prec), b = splitAngle(lon, 2, prec);
      return `${NS}${a[0]}° ${pad2(a[1])}' ${EW}${b[0]}° ${pad2(b[1])}'`;
    }
    case 'dms': {
      const a = splitAngle(lat, 3, prec), b = splitAngle(lon, 3, prec);
      return `${NS}${a[0]}° ${pad2(a[1])}' ${pad2(a[2])}" ${EW}${b[0]}° ${pad2(b[1])}' ${pad2(b[2])}"`;
    }
    case 'ddmmss':
      return `${packedAxis(lat, 'lat', prec)} ${packedAxis(lon, 'lon', prec)}`;
    case 'ddmmss_plain':
      return `${packedAxis(lat, 'lat', prec, false)} ${packedAxis(lon, 'lon', prec, false)}`;
    case 'utm': {
      const u = toUTM(lat, lon, opts.utmZone);
      return `${u.zone}${u.band} ${u.E.toFixed(prec)} ${u.N.toFixed(prec)}`;
    }
    case 'mgrs':
      return toMGRS(lat, lon, Math.min(5, Math.max(0, prec)));
    case 'tm35': {
      const t = toTM35(lat, lon);
      return `N ${t.N.toFixed(prec)} E ${t.E.toFixed(prec)}`;
    }
    default:
      return `${lat.toFixed(6)}, ${lon.toFixed(6)}`;
  }
}

// Single-axis helpers for templates: {lat:ddm} -> "N60° 10.191'"
export function formatAxis(value, axis, fmt, precision) {
  const h = axis === 'lat' ? (value < 0 ? 'S' : 'N') : (value < 0 ? 'W' : 'E');
  const prec = precision ?? DEFAULT_PRECISION[fmt] ?? 6;
  switch (fmt) {
    case 'dd_h': return `${h}${Math.abs(value).toFixed(prec)}°`;
    case 'ddm': { const a = splitAngle(value, 2, prec); return `${h}${a[0]}° ${pad2(a[1])}'`; }
    case 'dms': { const a = splitAngle(value, 3, prec); return `${h}${a[0]}° ${pad2(a[1])}' ${pad2(a[2])}"`; }
    case 'ddmmss': return packedAxis(value, axis, prec);
    case 'ddmmss_plain': return packedAxis(value, axis, prec, false);
    default: return value.toFixed(prec);
  }
}

// ---------------------------------------------------------------- parsing
function validLatLon(lat, lon) {
  return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
}

function parseGrid(s) {
  // MGRS
  const mg = s.replace(/\s+/g, '');
  if (/^\d{1,2}[C-HJ-NP-X][A-HJ-NP-Z][A-HJ-NP-V]\d*$/.test(mg) && /[A-Z]{3}/.test(mg)) {
    const r = fromMGRS(mg);
    if (r) return { lat: r.lat, lon: r.lon, format: 'mgrs' };
  }
  // UTM: 35V 385123 6672345 | 35 N 385123 6672345 | 35V 385123E 6672345N
  let m = s.match(/^(\d{1,2})\s*([C-HJ-NP-X])?\s+(\d{5,7}(?:\.\d+)?)\s*M?E?\s*[,;]?\s+(\d{6,8}(?:\.\d+)?)\s*M?N?$/);
  if (m) {
    const zone = +m[1];
    if (zone >= 1 && zone <= 60) {
      const hemi = m[2] && m[2] < 'N' ? 'S' : 'N';
      const r = fromUTM(zone, hemi, +m[3], +m[4]);
      if (validLatLon(r.lat, r.lon)) return { ...r, format: 'utm' };
    }
  }
  // ETRS-TM35FIN with labels: N 6672345 E 385123 | P=6672345 I=385123 | E 385123 N 6672345
  const tmLabel = s.replace(/ETRS[- ]?TM35FIN|TM35FIN|TM35|EUREF[- ]?FIN/g, ' ').trim();
  const NP = '[NP]\\s*[:=]?\\s*(\\d{7}(?:\\.\\d+)?)';
  const EI = '[EI]\\s*[:=]?\\s*(\\d{5,6}(?:\\.\\d+)?)';
  const ne = tmLabel.match(new RegExp(`^${NP}\\s*[,;]?\\s*${EI}$`));
  const en = tmLabel.match(new RegExp(`^${EI}\\s*[,;]?\\s*${NP}$`));
  if (ne || en) {
    const N = ne ? +ne[1] : +en[2], E = ne ? +ne[2] : +en[1];
    const r = fromTM35(N, E);
    if (validLatLon(r.lat, r.lon)) return { ...r, format: 'tm35' };
  }
  // Packed DDMMSS DDDMMSS: exactly 6 + 7 digits, optional hemisphere letters or sign, e.g. N614039 E0242125 or 614039 0242125
  const pk = s.match(/^([NS])?\s*([-+]?)(\d{6})(\.\d+)?\s*([NS])?\s*[,;/]?\s*([EW])?\s*([-+]?)(\d{7})(\.\d+)?\s*([EW])?$/);
  if (pk) {
    const val = (digits, frac, dd) => {
      const mi = +digits.slice(dd, dd + 2), se = +(digits.slice(dd + 2) + (frac || ''));
      return mi < 60 && se < 60 ? +digits.slice(0, dd) + mi / 60 + se / 3600 : NaN;
    };
    let lat = val(pk[3], pk[4], 2), lon = val(pk[8], pk[9], 3);
    if (pk[2] === '-' || (pk[1] || pk[5]) === 'S') lat = -lat;
    if (pk[7] === '-' || (pk[6] || pk[10]) === 'W') lon = -lon;
    if (validLatLon(lat, lon)) return { lat, lon, format: 'ddmmss' };
  }
  // ETRS-TM35FIN bare: two numbers, one ~6.6M-7.8M (N) and one 50k-800k (E), either order
  m = tmLabel.match(/^(\d{5,7}(?:\.\d+)?)\s*[,;\s/]\s*(\d{5,7}(?:\.\d+)?)$/);
  if (m) {
    const a = +m[1], b = +m[2];
    const isN = (v) => v >= 6500000 && v <= 7900000;
    const isE = (v) => v >= 20000 && v <= 900000;
    let N, E;
    if (isN(a) && isE(b)) { N = a; E = b; } else if (isN(b) && isE(a)) { N = b; E = a; }
    if (N !== undefined) {
      const r = fromTM35(N, E);
      if (validLatLon(r.lat, r.lon)) return { ...r, format: 'tm35' };
    }
    if ((a >= 3000000 && a < 4000000) || (b >= 3000000 && b < 4000000)) {
      return { error: 'Looks like KKJ/YKJ grid (3xxxxxx). Only ETRS-TM35FIN is supported.' };
    }
  }
  return null;
}

function tokenize(s) {
  const tokens = [];
  const re = /\s*(?:([NSEW])|([-+]?\d+(?:\.\d+)?)\s*(°|'|"|)|([,;/]))/y;
  let pos = 0;
  while (pos < s.length) {
    re.lastIndex = pos;
    const m = re.exec(s);
    if (!m) {
      if (/^\s*$/.test(s.slice(pos))) break;
      return null;
    }
    if (m[1]) tokens.push({ t: 'h', v: m[1] });
    else if (m[2] !== undefined) tokens.push({ t: 'n', v: parseFloat(m[2]), raw: m[2], sym: m[3] });
    else if (m[4]) tokens.push({ t: 'sep' });
    pos = re.lastIndex;
    if (m[0].length === 0) break;
  }
  return tokens;
}

function groupValue(nums) {
  if (!nums.length || nums.length > 3) return null;
  const [d, mi = 0, se = 0] = nums.map((n) => n.v);
  if (nums.length >= 2 && (mi < 0 || mi >= 60 || !Number.isInteger(d))) return null;
  if (nums.length === 3 && (se < 0 || se >= 60 || !Number.isInteger(mi))) return null;
  const neg = nums[0].raw.startsWith('-');
  const v = Math.abs(d) + mi / 60 + se / 3600;
  return neg ? -v : v;
}

function parseDegrees(s0) {
  let s = s0
    .replace(/^GEO:/, '')
    .replace(/[º˚]/g, '°')
    .replace(/[′’‘´`]/g, "'")
    .replace(/[″”“]|''/g, '"')
    .replace(/\b(LAT|LON|LNG|LATITUDE|LONGITUDE)\b\s*[:=]?/g, ' ')
    .replace(/(\d)\s*D(?=[\s\d])/g, '$1°');
  // Decimal comma (Finnish style): "60,1699 24,9384" or "60,1699; 24,9384"
  if (/\d,\d/.test(s) && !/\d\.\d/.test(s) && (s.includes(';') || /\d,\d+\s+[-+NSEW]?\s*\d/.test(s) || /\d,\d+\s*°/.test(s) || /\d,\d+\s*'/.test(s))) {
    s = s.replace(/(\d),(\d)/g, '$1.$2');
  }
  const tokens = tokenize(s);
  if (!tokens || !tokens.length) return null;
  const nums = tokens.filter((t) => t.t === 'n');
  const hs = tokens.filter((t) => t.t === 'h');
  let groups = [];

  if (hs.length === 2) {
    const prefix = tokens[0].t === 'h';
    let cur = null;
    if (prefix) {
      for (const t of tokens) {
        if (t.t === 'h') { cur = { h: t.v, nums: [] }; groups.push(cur); } else if (t.t === 'n') cur.nums.push(t);
      }
    } else {
      cur = { nums: [] };
      for (const t of tokens) {
        if (t.t === 'n') cur.nums.push(t);
        else if (t.t === 'h') { cur.h = t.v; groups.push(cur); cur = { nums: [] }; }
      }
      if (cur.nums.length) return null;
    }
  } else if (hs.length === 0) {
    const sepIdx = tokens.findIndex((t) => t.t === 'sep');
    if (sepIdx > 0) {
      groups = [
        { nums: tokens.slice(0, sepIdx).filter((t) => t.t === 'n') },
        { nums: tokens.slice(sepIdx + 1).filter((t) => t.t === 'n') },
      ];
    } else if (nums.some((n) => n.sym === '°')) {
      let cur = null;
      for (const n of nums) {
        if (!cur || (n.sym === '°' && cur.nums.length)) { cur = { nums: [] }; groups.push(cur); }
        cur.nums.push(n);
      }
    } else if (nums.length % 2 === 0 && nums.length <= 6) {
      const k = nums.length / 2;
      groups = [{ nums: nums.slice(0, k) }, { nums: nums.slice(k) }];
    }
  } else {
    return null;
  }
  if (groups.length !== 2) return null;
  const vals = groups.map((g) => {
    let v = groupValue(g.nums);
    if (v === null) return null;
    if (g.h === 'S' || g.h === 'W') v = -Math.abs(v);
    return v;
  });
  if (vals.includes(null)) return null;
  let lat, lon;
  if (groups[0].h || groups[1].h) {
    const latG = groups.findIndex((g) => g.h === 'N' || g.h === 'S');
    const lonG = groups.findIndex((g) => g.h === 'E' || g.h === 'W');
    if (latG < 0 || lonG < 0 || latG === lonG) return null;
    lat = vals[latG]; lon = vals[lonG];
  } else {
    [lat, lon] = vals;
    if (Math.abs(lat) > 90 && Math.abs(lon) <= 90) [lat, lon] = [lon, lat];
  }
  if (!validLatLon(lat, lon)) return null;
  const maxParts = Math.max(...groups.map((g) => g.nums.length));
  const format = maxParts === 1 ? 'dd' : maxParts === 2 ? 'ddm' : 'dms';
  return { lat, lon, format };
}

/**
 * Parse a coordinate string in any supported format.
 * Returns {lat, lon, format} or null (or {error} for recognised-but-unsupported).
 */
export function parseCoordinate(input) {
  if (input == null) return null;
  const s = String(input).trim().toUpperCase().replace(/\s+/g, ' ');
  if (!s) return null;
  return parseGrid(s) || parseDegrees(s);
}

// ---------------------------------------------------------------- distances
const R_EARTH = 6371008.8;

export function distance(lat1, lon1, lat2, lon2) {
  const p1 = lat1 * D2R, p2 = lat2 * D2R;
  const dp = p2 - p1, dl = (lon2 - lon1) * D2R;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function bearing(lat1, lon1, lat2, lon2) {
  const p1 = lat1 * D2R, p2 = lat2 * D2R, dl = (lon2 - lon1) * D2R;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return ((Math.atan2(y, x) * R2D) + 360) % 360;
}

export function formatDistance(m) {
  if (!Number.isFinite(m)) return '';
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10000 ? 2 : 1)} km`;
}
