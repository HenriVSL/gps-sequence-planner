// Run: node tests/coords.test.mjs
import * as C from '../static/js/coords.js';
let fail = 0, pass = 0;
const near = (a, b, tol) => Math.abs(a - b) <= tol;
function ok(cond, msg) { if (cond) pass++; else { fail++; console.log('FAIL:', msg); } }

// Washington Monument, classic MGRS example
// reference '18SUJ 23487 06483' (input only given to ~10 m, so allow 1 m of slack)
ok(/^18SUJ 2348[67] 0648[34]$/.test(C.toMGRS(38.8895, -77.0352)), 'MGRS Washington: ' + C.toMGRS(38.8895, -77.0352));
ok(C.toMGRS(0, 0, 5, false) === '31NAA6602100000', 'MGRS 0,0: ' + C.toMGRS(0, 0, 5, false));
// Central meridian of TM35FIN at 60N: E = 500000, N = 0.9996 * meridian arc(60°) ≈ 6651411.19 (GRS80)
let t = C.toTM35(60, 27);
ok(near(t.E, 500000, 0.001) && near(t.N, 6651411.19, 0.05), 'TM35 60N 27E: ' + JSON.stringify(t));
// UTM 35 at lat 0 / central meridian
let u = C.toUTM(0, 27); ok(near(u.E, 500000, 1e-6) && near(u.N, 0, 1e-6), 'UTM origin');
// Round trips over Finland
for (let lat = 59.5; lat <= 70.2; lat += 0.7) for (let lon = 19; lon <= 31.6; lon += 0.9) {
  const a = C.toTM35(lat, lon), b = C.fromTM35(a.N, a.E);
  ok(near(b.lat, lat, 1e-8) && near(b.lon, lon, 1e-8), `TM35 roundtrip ${lat},${lon}`);
  const u = C.toUTM(lat, lon), v = C.fromUTM(u.zone, u.hemi, u.E, u.N);
  ok(near(v.lat, lat, 1e-8) && near(v.lon, lon, 1e-8), `UTM roundtrip ${lat},${lon}`);
  const m = C.fromMGRS(C.toMGRS(lat, lon, 5, false));
  ok(m && C.distance(m.lat, m.lon, lat, lon) < 1.5, `MGRS roundtrip ${lat},${lon} ${C.toMGRS(lat, lon)}`);
  for (const f of ['dd', 'dd_h', 'ddm', 'dms', 'ddmmss', 'ddmmss_plain', 'utm', 'mgrs', 'tm35']) {
    const s = C.formatLatLon(lat, lon, f), p = C.parseCoordinate(s);
    ok(p && !p.error && C.distance(p.lat, p.lon, lat, lon) < (f.startsWith('ddmmss') ? 25 : 2), `parse(format ${f}) ${s} -> ${JSON.stringify(p)}`);
  }
}
// Southern / western hemisphere round trips
for (const [lat, lon] of [[-33.8568, 151.2153], [40.6892, -74.0445], [-22.9519, -43.2105]]) {
  for (const f of ['dd', 'ddm', 'dms', 'utm', 'mgrs']) {
    const s = C.formatLatLon(lat, lon, f), p = C.parseCoordinate(s);
    ok(p && C.distance(p.lat, p.lon, lat, lon) < 2, `parse ${f} ${s} -> ${JSON.stringify(p)}`);
  }
}
// Free-form inputs
const H = [60.169856, 24.938379];
const inputs = [
  '60.169856, 24.938379', '60.169856 24.938379', '60,169856 24,938379', '60,169856; 24,938379',
  'N60.169856 E24.938379', '60.169856N 24.938379E', "N 60° 10.191' E 24° 56.303'",
  "60°10.191'N 24°56.303'E", `N60°10'11.5" E24°56'18.2"`, `60°10'11.5"N, 24°56'18.2"E`,
  '60 10.191 24 56.303', '60 10 11.5 24 56 18.2', 'lat 60.169856 lon 24.938379', 'geo:60.169856,24.938379',
  "N 60° 10,191' E 24° 56,303'", '24.938379E 60.169856N', `60°10′11.5″N 24°56′18.2″E`,
];
for (const s of inputs) { const p = C.parseCoordinate(s); ok(p && C.distance(p.lat, p.lon, ...H) < 5, `parse "${s}" -> ${JSON.stringify(p)}`); }
const tm = C.toTM35(...H), tmN = Math.round(tm.N), tmE = Math.round(tm.E);
for (const s of [`N ${tmN} E ${tmE}`, `P=${tmN} I=${tmE}`, `${tmN} ${tmE}`, `${tmE}, ${tmN}`, `ETRS-TM35FIN N:${tmN} E:${tmE}`, `E ${tmE} N ${tmN}`]) {
  const p = C.parseCoordinate(s); ok(p && p.format === 'tm35' && C.distance(p.lat, p.lon, ...H) < 2, `parse "${s}" -> ${JSON.stringify(p)}`);
}
for (const s of ['35V 385', 'hello', '', '95 200', 'N 60 E']) { const p = C.parseCoordinate(s); ok(!p || p.error, `reject "${s}" -> ${JSON.stringify(p)}`); }
ok(C.parseCoordinate('3385000 6675000')?.error, 'KKJ detection');
// carry in rounding: 59.99999999 -> 60° 00.000'
ok(C.formatLatLon(59.9999999, 24, 'ddm') === "N60° 00.000' E24° 00.000'", 'ddm carry: ' + C.formatLatLon(59.9999999, 24, 'ddm'));
ok(C.formatLatLon(59.9999999, 24, 'dms') === `N60° 00' 00.0" E24° 00' 00.0"`, 'dms carry');
// Packed DDMMSS DDDMMSS (user's example: 61° 40' 39" N, 024° 21' 25" E -> N614039 E0242125)
const EX = [61 + 40 / 60 + 39 / 3600, 24 + 21 / 60 + 25 / 3600];
ok(C.formatLatLon(...EX, 'ddmmss') === 'N614039 E0242125', 'packed format: ' + C.formatLatLon(...EX, 'ddmmss'));
ok(C.formatLatLon(...EX, 'ddmmss', { precision: 1 }) === 'N614039.0 E0242125.0', 'packed with decimals');
ok(C.formatLatLon(5.0001, 4.0001, 'ddmmss') === 'N050000 E0040000', 'packed zero padding: ' + C.formatLatLon(5.0001, 4.0001, 'ddmmss'));
ok(C.formatLatLon(-33.8568, -151.2153, 'ddmmss') === 'S335124 W1511255', 'packed S/W: ' + C.formatLatLon(-33.8568, -151.2153, 'ddmmss'));
ok(C.formatLatLon(59.99999, 24, 'ddmmss') === 'N600000 E0240000', 'packed carry');
ok(C.formatLatLon(...EX, 'ddmmss_plain') === '614039 0242125', 'plain packed: ' + C.formatLatLon(...EX, 'ddmmss_plain'));
ok(C.formatLatLon(-33.8568, -151.2153, 'ddmmss_plain') === '-335124 -1511255', 'plain packed S/W');
ok(JSON.stringify(C.dmsParts(EX[0], 'lat')) === '{"h":"N","deg":"61","min":"40","sec":"39"}', 'dmsParts lat ' + JSON.stringify(C.dmsParts(EX[0], 'lat')));
ok(JSON.stringify(C.dmsParts(EX[1], 'lon')) === '{"h":"E","deg":"024","min":"21","sec":"25"}', 'dmsParts lon');
ok(JSON.stringify(C.dmsParts(59.99999, 'lat')) === '{"h":"N","deg":"60","min":"00","sec":"00"}', 'dmsParts carry');
ok(C.formatAxis(EX[0], 'lat', 'ddmmss') === 'N614039' && C.formatAxis(EX[1], 'lon', 'ddmmss') === 'E0242125', 'packed axis');
for (const s of ['614039 0242125', '614039, 0242125', '614039N 0242125E', 'N614039 E0242125', 'N 614039 E 0242125', 'N614039E0242125', '6140390242125', '614039.0 0242125.0']) {
  const p = C.parseCoordinate(s); ok(p && p.format === 'ddmmss' && Math.abs(p.lat - EX[0]) < 1e-9 && Math.abs(p.lon - EX[1]) < 1e-9, `packed parse "${s}" -> ${JSON.stringify(p)}`);
}
for (const s of ['-335124 -1511255', 'S335124 W1511255']) { const p = C.parseCoordinate(s); ok(p && p.lat < -33.85 && p.lon < -151.2, 'packed parse S/W ' + s); }
ok(!C.parseCoordinate('616039 0242125') || C.parseCoordinate('616039 0242125').format !== 'ddmmss', 'packed rejects 60+ minutes');
{ const p = C.parseCoordinate('385610 6672114'); ok(p && p.format === 'tm35', 'E-first TM35 not mistaken for packed: ' + JSON.stringify(p)); }
console.log('Helsinki:', ['dd','ddm','dms','utm','mgrs','tm35'].map(f => C.formatLatLon(...H, f)).join(' | '));
console.log(`${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
