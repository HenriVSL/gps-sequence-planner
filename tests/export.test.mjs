// Run: node tests/export.test.mjs
import * as X from '../static/js/exporters.js';
import * as I from '../static/js/importers.js';
let fail = 0, pass = 0;
function eq(a, b, msg) { if (a === b) pass++; else { fail++; console.log(`FAIL ${msg}\n  got:      ${JSON.stringify(a)}\n  expected: ${JSON.stringify(b)}`); } }
function ok(c, msg) { if (c) pass++; else { fail++; console.log('FAIL', msg); } }

const wps = [
  { id: 'a', num: 1, name: 'Parking', desc: 'Free, 20 cars', sym: 'Parking Area', lat: 60.293100, lon: 24.557400 },
  { id: 'b', num: 2, name: 'Lake "shore"', desc: '', sym: 'Flag, Blue', lat: 60.300833, lon: 24.568667 },
  { id: 'c', num: 7, name: 'Hut & fire', desc: '', sym: 'Shelter', lat: 60.310000, lon: 24.580000 },
];
const seqs = [
  { id: 's1', name: 'Morning', items: ['a', 'b', 'c', 'a'] },
  { id: 's2', name: 'Short', items: ['c', 'b'] },
];
const app = { coordFormat: 'dd' };

// default waypoint text
eq(X.waypointsText(wps, {}, app).split('\n')[0], '1\tParking\t60.293100, 24.557400', 'default wp text');
// CSV preset quotes
const csv = X.waypointsText(wps, X.WP_TEXT_PRESETS['CSV'], app).split('\n');
eq(csv[0], 'num,name,lat,lon,description', 'csv header');
eq(csv[1], '1,Parking,60.293100,24.557400,"Free, 20 cars"', 'csv quoting');
eq(csv[2], '2,"Lake ""shore""",60.300833,24.568667,', 'csv quote escaping');
// spec chains / zero pad / formats
eq(X.waypointsText([wps[0]], { template: '{num:03}|{name:upper|4}|{lat:ddm}|{coord:mgrs}|{coord:ddm.1}|{{x}}' }, app), "001|PARK|N60° 17.586'|35VLG 64985 86554|N60° 17.6' E24° 33.4'|{x}", 'specs');
eq(X.waypointsText([wps[0]], { template: '{unknown} {lat:2}' }, app), '{unknown} 60.29', 'unknown left intact');
eq(X.waypointsText([{ ...wps[0], lat: 61 + 40 / 60 + 39 / 3600, lon: 24 + 21 / 60 + 25 / 3600 }], { template: '{lat:ddmmss} {lon:ddmmss}|{coord:ddmmss}' }, app), 'N614039 E0242125|N614039 E0242125', 'packed template');
eq(X.waypointsText([wps[0]], { coordFormat: 'ddmmss', template: '{coord}' }, app), 'N601735 E0243327', 'packed coordFormat');
// filter + regex rules
eq(X.waypointsText(wps, { template: '{name}', filter: '^(1|7)$' }, app), 'Parking\nHut & fire', 'filter by number');
eq(X.waypointsText(wps, { template: '{lat:4};{lon:4}', rules: [{ find: '(\\d)\\.(\\d)', replace: '$1,$2', flags: 'g' }] }, app).split('\n')[0], '60,2931;24,5574', 'regex rule decimal comma');
eq(X.waypointsText(wps, { template: '{name}', rules: [{ find: '^', replace: '> ', flags: 'gm' }, { find: '\\n', replace: '\\n\\n', flags: 'g' }] }, app), '> Parking\n\n> Lake "shore"\n\n> Hut & fire', 'multiline rules + escapes');
let threw = false; try { X.waypointsText(wps, { rules: [{ find: '(', replace: '' }] }, app); } catch { threw = true; } ok(threw, 'bad regex throws');
// sequences default: numbers
eq(X.sequencesText(seqs, wps, {}, app), 'Morning: 1, 2, 7, 1\nShort: 7, 2', 'default seq text (numbers)');
eq(X.sequencesText(seqs, wps, { refMode: 'name', itemSeparator: ' > ' }, app), 'Morning: Parking > Lake "shore" > Hut & fire > Parking\nShort: Hut & fire > Lake "shore"', 'seq names');
eq(X.sequencesText([seqs[1]], wps, { refMode: 'coord', coordFormat: 'dd' }, app), 'Short: 60.310000, 24.580000, 60.300833, 24.568667', 'seq coords');
const item = X.sequencesText([seqs[1]], wps, X.SEQ_TEXT_PRESETS['Itemized with legs'], app);
ok(/^Short \(1\.\d\d km\)\n  1\. #7 Hut & fire .* 0\.00 km @ °\n  2\. #2/.test(item), 'itemized: ' + item);
// GPX
const g = X.waypointsGPX(wps, { nameMode: 'num_name' });
ok(g.includes('<name>001 Parking</name>') && g.includes('<sym>Parking Area</sym>') && g.includes('Lake &quot;shore&quot;') && g.includes('Hut &amp; fire'), 'gpx waypoints');
ok(g.startsWith('<?xml') && g.includes('xmlns="http://www.topografix.com/GPX/1/1"') && g.trim().endsWith('</gpx>'), 'gpx envelope');
const r = X.sequencesGPX(seqs, wps, { as: 'route' });
eq((r.match(/<rte>/g) || []).length, 2, 'two routes'); eq((r.match(/<rtept /g) || []).length, 6, 'six rtepts'); ok(!r.includes('<wpt'), 'no wpts by default');
const t = X.sequencesGPX(seqs, wps, { as: 'track', includeWaypoints: true });
eq((t.match(/<trkpt /g) || []).length, 6, 'track points'); eq((t.match(/<wpt /g) || []).length, 3, 'included wpts');

// import: auto
const auto = I.parseTextAuto(`1 Parking 60.2931 24.5574
2 Lake shore N60° 18.050' E24° 34.120'
3\tHut\t35VLG 75270 86880
Campfire N 6688812 E 374002
12 Tower 614039 0242125
60,2931 24,5574
garbage line`);
eq(auto.length, 7, 'auto rows'); eq(auto[4].num, 12); eq(auto[4].name, 'Tower'); eq(auto[4].format, 'ddmmss');
eq(auto[0].num, 1); eq(auto[0].name, 'Parking'); eq(auto[1].name, 'Lake shore'); eq(auto[1].num, 2);
ok(Math.abs(auto[1].lat - 60.300833) < 1e-5, 'auto ddm lat');
eq(auto[2].name, 'Hut'); eq(auto[2].format, 'mgrs'); eq(auto[3].name, 'Campfire'); eq(auto[3].format, 'tm35');
ok(Math.abs(auto[5].lon - 24.5574) < 1e-9, 'decimal comma line');
ok(auto[6].error, 'garbage flagged');
// regex
const rx = I.parseTextRegex('a;60.1;24.9\nb;61,5;25,5\n', '^(?<name>[^;]*);(?<lat>[^;]+);(?<lon>.+)$', 'gm');
eq(rx.length, 2); eq(rx[1].name, 'b'); ok(Math.abs(rx[1].lat - 61.5) < 1e-9, 'regex decimal comma');
const rx2 = I.parseTextRegex('WP 12: N60 10.191 E24 56.303 Cabin', '(?<num>\\d+):\\s*(?<coord>N[\\d. ]+E[\\d. ]+?)\\s+(?<name>[A-Za-z]+)$', 'gm');
eq(rx2[0]?.num, 12, 'regex num'); eq(rx2[0]?.name, 'Cabin');
// sequence refs
const refs = I.parseSequenceRefs('1, 7 -> lake "shore"; 99\nParking', wps);
eq(refs.ids.join(','), 'a,c,b,a', 'seq refs'); eq(refs.missing.join(','), '99', 'missing refs');

console.log(`${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
