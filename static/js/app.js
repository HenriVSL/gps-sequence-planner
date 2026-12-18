// GPS Sequence Planner – UI
import { FORMATS, formatLatLon, parseCoordinate, formatDistance, distance } from './coords.js';
import * as X from './exporters.js';
import * as I from './importers.js';
import { Store, api, normalizeProject } from './store.js';
import { MapView, maplibregl } from './mapview.js';

// ---------------------------------------------------------------- tiny DOM helper
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked' || k === 'selected' || k === 'disabled' || k === 'hidden' || k === 'open') el[k] = !!v;
    else if (k === 'html') el.innerHTML = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  const add = (c) => {
    if (c === null || c === undefined || c === false) return;
    if (Array.isArray(c)) c.forEach(add);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  };
  kids.forEach(add);
  return el;
}
const $ = (s, r = document) => r.querySelector(s);
const opt = (value, label, selected) => h('option', { value, selected }, label);

let toastTimer;
function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'show' + (isError ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = ''), isError ? 5000 : 2500);
}

function download(name, text, mime = 'text/plain') {
  const blob = new Blob([text], { type: `${mime};charset=utf-8` });
  const a = h('a', { href: URL.createObjectURL(blob), download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('Copied to clipboard'); } catch { toast('Clipboard not available', true); }
}

function safeFile(s) { return String(s || 'export').replace(/[^\wäöåÄÖÅ.-]+/g, '_'); }

// ---------------------------------------------------------------- state
const store = new Store();
let mapView;
let status = { maps: [], layers: [] };

const DEFAULT_SETTINGS = {
  coordFormat: 'ddm', utmZone: 0, base: null, lang: 'fi', showLabels: true,
  wpExport: { kind: 'gpx', scope: 'all', gpxName: 'name', ext: 'txt', text: { ...X.DEFAULT_WP_TEXT } },
  seqExport: { kind: 'gpx_route', which: 'all', gpxName: 'name', includeWpts: false, ext: 'txt', text: { ...X.DEFAULT_SEQ_TEXT } },
  userPresets: { wp: {}, seq: {} },
};
let settings = structuredClone(DEFAULT_SETTINGS);

const ui = {
  tab: 'wps', mode: 'pan', selected: new Set(), activeSeqId: null, editingId: null,
  filter: '', sort: 'num', insertAt: null, showNewFromList: false,
  imp: { text: '', mode: 'auto', regex: '^(?<num>\\d+)\\s+(?<name>.+?)\\s+(?<coord>[NS]?\\s*\\d.*)$', flags: 'gm', keepNums: true, makeSeq: false, seqName: 'Imported', gpx: null, gpxFile: '', gpxOpts: { wpts: true, routes: true, tracks: false } },
  prefetch: { layer: '', minz: null, maxz: null, estimate: null, timer: null },
};

const appOpts = () => ({ coordFormat: settings.coordFormat, utmZone: settings.utmZone || undefined });
const fmt = (wp) => formatLatLon(wp.lat, wp.lon, settings.coordFormat, { utmZone: settings.utmZone || undefined });
const P = () => store.project;
const activeSeq = () => P().sequences.find((s) => s.id === ui.activeSeqId) || null;

// ---------------------------------------------------------------- settings persistence
let settingsTimer;
function saveSettings() {
  localStorage.setItem('wpp:settings', JSON.stringify(settings));
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(() => api.put('/api/settings', settings).catch(() => {}), 500);
}
function mergeSettings(base, over) {
  const out = structuredClone(base);
  for (const [k, v] of Object.entries(over || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) out[k] = mergeSettings(out[k], v);
    else out[k] = v;
  }
  return out;
}

// ---------------------------------------------------------------- boot
async function boot() {
  try { status = await api.get('/api/status'); } catch { toast('Server not reachable – running without backend', true); }
  let server = {};
  try { server = await api.get('/api/settings'); } catch { /* ignore */ }
  let local = {};
  try { local = JSON.parse(localStorage.getItem('wpp:settings') || '{}'); } catch { /* ignore */ }
  settings = mergeSettings(mergeSettings(DEFAULT_SETTINGS, local), server);

  mapView = new MapView('map', status);
  fillTopbar();
  applyBase(settings.base);
  bindMapEvents();
  bindGlobalEvents();

  store.addEventListener('change', () => { renderPanel(); syncMap(); updateUndo(); });
  store.addEventListener('load', () => onProjectLoaded());
  store.addEventListener('savestate', (e) => {
    const el = $('#saveState');
    const s = e.detail.state;
    el.className = 'save-state' + (s === 'error' ? ' error' : '');
    el.textContent = { saved: '✓ Saved', pending: '● Unsaved', saving: 'Saving…', error: `⚠ Save failed (kept in browser): ${e.detail.msg || ''}` }[s] || '';
  });

  const projects = await store.listProjects();
  const last = localStorage.getItem('wpp:lastProject');
  if (projects.find((p) => p.name === last)) await store.open(last);
  else if (projects.length) await store.open(projects[0].name);
  else {
    try { await store.create('default'); } catch { await store.open('default'); }
  }
  await refreshProjectSelect();
}

function onProjectLoaded() {
  ui.selected.clear();
  ui.editingId = null;
  ui.activeSeqId = P().sequences[0]?.id || null;
  ui.insertAt = null;
  const v = P().view;
  if (v) mapView.setView(v);
  else if (P().waypoints.length) mapView.fitPoints(P().waypoints);
  refreshProjectSelect();
  renderPanel();
  syncMap();
}

async function refreshProjectSelect() {
  const sel = $('#projectSelect');
  const list = await store.listProjects();
  const names = list.map((p) => p.name);
  if (!names.includes(P().name)) names.push(P().name);
  sel.replaceChildren(...names.sort((a, b) => a.localeCompare(b)).map((n) => opt(n, n, n === P().name)));
}

function fillTopbar() {
  const cf = $('#coordFormat');
  cf.replaceChildren(...FORMATS.map((f) => opt(f.id, f.label, f.id === settings.coordFormat)));
  cf.onchange = () => { settings.coordFormat = cf.value; saveSettings(); renderPanel(); };
  fillBaseSelect($('#baseSelect'));
  $('#baseSelect').onchange = (e) => applyBase(e.target.value);
  $('#projectSelect').onchange = async (e) => { await store.flush(); await store.open(e.target.value); };
  $('#projNew').onclick = async () => {
    const name = prompt('New project name:');
    if (!name) return;
    try { await store.flush(); await store.create(name.trim()); await refreshProjectSelect(); } catch (err) { toast(err.message, true); }
  };
  $('#projRename').onclick = async () => {
    const name = prompt('Rename project to:', P().name);
    if (!name || name === P().name) return;
    try { await store.rename(name.trim()); await refreshProjectSelect(); } catch (err) { toast(err.message, true); }
  };
  $('#projDelete').onclick = async () => {
    if (!confirm(`Delete project "${P().name}"? (The file is kept as .deleted in data/projects/)`)) return;
    try {
      await store.remove();
      const list = await store.listProjects();
      if (list.length) await store.open(list[0].name); else await store.create('default');
      await refreshProjectSelect();
    } catch (err) { toast(err.message, true); }
  };
  $('#undoBtn').onclick = () => store.undo();
  $('#redoBtn').onclick = () => store.redo();
  for (const b of document.querySelectorAll('#tabs button')) b.onclick = () => setTab(b.dataset.tab);
  for (const b of document.querySelectorAll('#maptools [data-mode]')) b.onclick = () => setMode(b.dataset.mode);
  updateUndo();
}

function fillBaseSelect(sel) {
  const opts = mapView.baseOptions();
  sel.replaceChildren(...opts.map((o) => opt(o.id, o.label, o.id === mapView.base)));
}

function applyBase(id) {
  const o = mapView.setBase(id, { lang: settings.lang });
  if (o) {
    settings.base = o.id;
    saveSettings();
    $('#baseSelect').value = o.id;
  }
  const nomap = $('#nomap');
  if (!status.maps?.length) {
    nomap.hidden = !!sessionStorage.getItem('wpp:nomapClosed');
    const problems = status.map_problems || [];
    nomap.replaceChildren(
      h('b', {}, problems.length ? 'The offline map could not be loaded. ' : 'No offline map installed yet. '),
      problems.map((p) => h('div', { class: 'err' }, p)),
      'Showing an online layer for now (viewed tiles are cached). To install the offline map, put the release files ',
      h('code', {}, 'finland.pmtiles.001'), ', ', h('code', {}, '.002'), ' … into ',
      h('div', { style: { margin: '6px 0' } }, h('code', {}, status.maps_dir || 'data/maps/')),
      'or run ', h('code', {}, 'python3 setup_offline.py'), ', then restart the server. ',
      h('button', { class: 'small', onclick: () => { nomap.hidden = true; sessionStorage.setItem('wpp:nomapClosed', '1'); } }, 'Dismiss'),
    );
  } else nomap.hidden = true;
}

function updateUndo() {
  $('#undoBtn').disabled = !store.undoStack.length;
  $('#redoBtn').disabled = !store.redoStack.length;
}

function setTab(tab) {
  ui.tab = tab;
  for (const b of document.querySelectorAll('#tabs button')) b.classList.toggle('active', b.dataset.tab === tab);
  $('#panel').scrollTop = 0;
  renderPanel();
}

function setMode(mode) {
  ui.mode = mode;
  for (const b of document.querySelectorAll('#maptools [data-mode]')) b.classList.toggle('active', b.dataset.mode === mode);
  mapView.setCursor(mode);
  if (mode === 'seq' && !activeSeq()) {
    const s = store.addSequence();
    ui.activeSeqId = s.id;
  }
  if (mode === 'seq' && ui.tab !== 'seqs') setTab('seqs');
  updateHint();
  syncMap();
}

function updateHint() {
  const el = $('#modeHint');
  if (ui.mode === 'add') el.textContent = 'Click the map to add waypoints · drag markers to move · Esc to stop';
  else if (ui.mode === 'seq') {
    const s = activeSeq();
    const where = ui.insertAt !== null ? ` at position ${ui.insertAt + 1}` : '';
    el.textContent = s ? `Building "${s.name}"${where}: click waypoints to append (click empty map = new waypoint + append) · Esc to stop` : '';
  } else el.textContent = '';
}

// ---------------------------------------------------------------- map sync / events
function syncMap() {
  if (!mapView) return;
  const s = activeSeq();
  mapView.syncMarkers(P(), { selected: ui.selected, activeSeq: s, showLabels: settings.showLabels });
  mapView.setSequences(P(), ui.activeSeqId);
  updateHint();
}

function appendToActive(wpId) {
  let s = activeSeq();
  if (!s) { s = store.addSequence(); ui.activeSeqId = s.id; }
  const sid = s.id;
  store.mutate((p) => {
    const seq = p.sequences.find((x) => x.id === sid);
    const at = ui.insertAt === null ? seq.items.length : Math.min(ui.insertAt, seq.items.length);
    seq.items.splice(at, 0, wpId);
    if (ui.insertAt !== null) ui.insertAt = at + 1;
  });
}

function bindMapEvents() {
  mapView.addEventListener('mapclick', (e) => {
    const { lat, lon } = e.detail;
    if (ui.mode === 'add') {
      const wp = store.addWaypoint(lat, lon);
      ui.selected = new Set([wp.id]);
      syncMap(); renderPanel();
      scrollToWp(wp.id);
    } else if (ui.mode === 'seq') {
      store.batch(() => appendToActive(store.addWaypoint(lat, lon).id));
    } else if (ui.selected.size) {
      ui.selected.clear(); syncMap(); renderPanel();
    }
  });
  mapView.addEventListener('markerclick', (e) => {
    const { id, shift, ctrl } = e.detail;
    if (ui.mode === 'seq') return appendToActive(id);
    if (shift || ctrl) { if (ui.selected.has(id)) ui.selected.delete(id); else ui.selected.add(id); } else ui.selected = new Set([id]);
    syncMap(); renderPanel(); scrollToWp(id);
  });
  mapView.addEventListener('markerdblclick', (e) => {
    ui.selected = new Set([e.detail.id]);
    ui.editingId = e.detail.id;
    setTab('wps'); syncMap(); scrollToWp(e.detail.id);
  });
  mapView.addEventListener('markerdrag', (e) => {
    const { id, lat, lon } = e.detail;
    store.mutate((p) => { const w = p.waypoints.find((x) => x.id === id); if (w) { w.lat = lat; w.lon = lon; } });
  });
  mapView.addEventListener('cursor', (e) => {
    $('#cursorPos').textContent = formatLatLon(e.detail.lat, e.detail.lon, settings.coordFormat, { utmZone: settings.utmZone || undefined });
  });
  mapView.addEventListener('view', (e) => {
    P().view = e.detail;
    $('#zoomInfo').textContent = `z${e.detail.zoom.toFixed(1)}`;
    if (store.saveState === 'saved') { clearTimeout(store._viewTimer); store._viewTimer = setTimeout(() => store.flush(true), 1500); }
  });
}

function scrollToWp(id) {
  if (ui.tab !== 'wps') return;
  requestAnimationFrame(() => $(`.wpitem[data-id="${id}"]`)?.scrollIntoView({ block: 'nearest' }));
}

let gotoPopup;
function showCoordPopup(lat, lon) {
  gotoPopup?.remove();
  const lines = FORMATS.map((f) => {
    const s = formatLatLon(lat, lon, f.id);
    return h('div', { class: 'mono small', style: { cursor: 'copy' }, title: 'Click to copy', onclick: () => copyText(s) }, s);
  });
  const box = h('div', {}, ...lines, h('div', { class: 'row' },
    h('button', { class: 'primary small', onclick: () => { const wp = store.addWaypoint(lat, lon); ui.selected = new Set([wp.id]); gotoPopup.remove(); syncMap(); renderPanel(); } }, '+ Add waypoint here'),
    activeSeq() && h('button', { class: 'small', onclick: () => { store.batch(() => appendToActive(store.addWaypoint(lat, lon).id)); gotoPopup.remove(); } }, `+ add to "${activeSeq().name}"`)));
  gotoPopup = new maplibregl.Popup({ closeOnClick: true, maxWidth: '340px' }).setLngLat([lon, lat]).setDOMContent(box).addTo(mapView.map);
}

function bindGlobalEvents() {
  const goto = $('#gotoInput');
  goto.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const p = parseCoordinate(goto.value);
    if (!p || p.error) { goto.classList.add('invalid'); toast(p?.error || 'Could not parse that coordinate', true); return; }
    goto.classList.remove('invalid');
    mapView.flyTo(p.lat, p.lon, Math.max(mapView.map.getZoom(), 14));
    showCoordPopup(p.lat, p.lon);
  });
  goto.addEventListener('input', () => goto.classList.remove('invalid'));

  document.addEventListener('keydown', (e) => {
    const t = e.target;
    const typing = t.matches?.('input, textarea, select, [contenteditable]');
    if ((e.ctrlKey || e.metaKey) && !typing && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) store.redo(); else store.undo(); return; }
    if ((e.ctrlKey || e.metaKey) && !typing && e.key.toLowerCase() === 'y') { e.preventDefault(); store.redo(); return; }
    if (e.key === 'Escape') { if (typing) t.blur(); setMode('pan'); ui.insertAt = null; renderPanel(); return; }
    if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'a' || e.key === 'A') setMode('add');
    else if (e.key === 's' || e.key === 'S') setMode('seq');
    else if ((e.key === 'Delete' || e.key === 'Backspace') && ui.selected.size) { e.preventDefault(); deleteSelected(); }
    else if (e.key === 'l' || e.key === 'L') { settings.showLabels = !settings.showLabels; saveSettings(); syncMap(); }
  });

  window.addEventListener('pagehide', () => store.flushOnExit());

  let dragDepth = 0;
  document.addEventListener('dragenter', (e) => { if (e.dataTransfer?.types?.includes('Files')) { dragDepth++; document.body.classList.add('dragover'); } });
  document.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragover'); } });
  document.addEventListener('dragover', (e) => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); });
  document.addEventListener('drop', (e) => {
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragover');
    handleFile(e.dataTransfer.files[0]);
  });
}

function deleteSelected() {
  const ids = [...ui.selected];
  const usedIn = P().sequences.filter((s) => s.items.some((id) => ui.selected.has(id)));
  const msg = `Delete ${ids.length} waypoint(s)?` + (usedIn.length ? `\nThey will also be removed from: ${usedIn.map((s) => s.name).join(', ')}` : '');
  if (!confirm(msg)) return;
  ui.selected.clear();
  store.deleteWaypoints(ids);
}

// ---------------------------------------------------------------- panel rendering
function renderPanel() {
  const panel = $('#panel');
  const ae = document.activeElement;
  const key = panel.contains(ae) ? ae?.dataset?.key : null;
  let sel = null;
  try { if (key && typeof ae.selectionStart === 'number') sel = [ae.selectionStart, ae.selectionEnd]; } catch { /* n/a */ }
  const scroll = panel.scrollTop;
  const build = { wps: panelWaypoints, seqs: panelSequences, export: panelExport, import: panelImport, settings: panelSettings }[ui.tab];
  panel.replaceChildren(...[].concat(build()).flat(Infinity).filter(Boolean));
  panel.scrollTop = scroll;
  if (key) {
    const el = panel.querySelector(`[data-key="${CSS.escape(key)}"]`);
    if (el) { el.focus(); try { if (sel) el.setSelectionRange(...sel); } catch { /* n/a */ } }
  }
  updateHint();
}

// ---------------------------------------------------------------- Waypoints panel
function sortedWaypoints() {
  const list = [...P().waypoints];
  if (ui.sort === 'num') list.sort((a, b) => a.num - b.num);
  else if (ui.sort === 'name') list.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  return list;
}
function filteredWaypoints() {
  const q = ui.filter.trim().toLowerCase();
  const list = sortedWaypoints();
  if (!q) return list;
  return list.filter((w) => String(w.num) === q || w.name.toLowerCase().includes(q) || (w.desc || '').toLowerCase().includes(q));
}

function panelWaypoints() {
  const addCoord = h('input', { type: 'text', class: 'grow mono', placeholder: 'Coordinate in any format', 'data-key': 'addcoord', spellcheck: 'false' });
  const addName = h('input', { type: 'text', placeholder: 'Name (optional)', style: { width: '120px' }, 'data-key': 'addname' });
  const fb = h('div', { class: 'hint' }, 'Formats: 60.1699 24.9384 · N60° 10.191\' E24° 56.303\' · 60°10\'11"N 24°56\'18"E · N601012 E0245618 (DDMMSS DDDMMSS) · 35V 385610 6672114 · 35VLG 85609 72113 · N 6672114 E 385610 (ETRS-TM35FIN)');
  const doAdd = () => {
    const p = parseCoordinate(addCoord.value);
    if (!p || p.error) { addCoord.classList.add('invalid'); fb.className = 'err'; fb.textContent = p?.error || 'Could not parse coordinate'; return; }
    const wp = store.addWaypoint(p.lat, p.lon, { name: addName.value.trim() || undefined });
    ui.selected = new Set([wp.id]);
    mapView.flyTo(p.lat, p.lon);
    syncMap(); renderPanel();
    $('[data-key="addcoord"]')?.focus();
  };
  addCoord.addEventListener('input', () => {
    addCoord.classList.remove('invalid');
    const p = parseCoordinate(addCoord.value);
    if (!addCoord.value.trim()) return;
    if (p && !p.error) { fb.className = 'okc'; fb.textContent = `✓ ${p.format.toUpperCase()} → ${formatLatLon(p.lat, p.lon, 'dd')}`; } else { fb.className = 'hint'; fb.textContent = p?.error || '…'; }
  });
  addCoord.addEventListener('keydown', (e) => e.key === 'Enter' && doAdd());
  addName.addEventListener('keydown', (e) => e.key === 'Enter' && doAdd());

  const list = filteredWaypoints();
  const ul = h('ul', { class: 'wplist' });
  const fillList = () => {
    const items = filteredWaypoints();
    ul.replaceChildren(...items.map(wpItem));
    if (!items.length) ul.append(h('li', { class: 'hint' }, P().waypoints.length ? 'No matches.' : 'No waypoints yet. Press A and click the map, or add by coordinate above.'));
  };
  fillList();
  const nSel = ui.selected.size;

  return [
    h('h3', {}, 'Add waypoint'),
    h('div', { class: 'row' }, addCoord, addName, h('button', { class: 'primary', onclick: doAdd }, 'Add')),
    fb,
    h('h3', {}, `Waypoints (${P().waypoints.length})`),
    h('div', { class: 'row' },
      h('input', { type: 'search', class: 'grow', placeholder: 'Filter by number, name, description', value: ui.filter, 'data-key': 'wpfilter', oninput: (e) => { ui.filter = e.target.value; fillList(); } }),
      h('select', { onchange: (e) => { ui.sort = e.target.value; renderPanel(); } },
        opt('num', 'Sort: number', ui.sort === 'num'), opt('name', 'Sort: name', ui.sort === 'name'), opt('added', 'Sort: added', ui.sort === 'added'))),
    h('div', { class: 'row' },
      h('button', { class: 'small', onclick: () => { filteredWaypoints().forEach((w) => ui.selected.add(w.id)); syncMap(); renderPanel(); } }, 'Select all'),
      h('button', { class: 'small', disabled: !nSel, onclick: () => { ui.selected.clear(); syncMap(); renderPanel(); } }, 'Clear selection'),
      h('button', { class: 'small danger-text', disabled: !nSel, onclick: deleteSelected }, `Delete selected${nSel ? ` (${nSel})` : ''}`),
      h('button', { class: 'small', disabled: !list.length, onclick: () => mapView.fitPoints(nSel ? P().waypoints.filter((w) => ui.selected.has(w.id)) : list) }, nSel ? 'Zoom to selected' : 'Zoom to all'),
      h('button', { class: 'small', disabled: !P().waypoints.length, onclick: renumber, title: 'Renumber 1…N in the current sort order' }, 'Renumber…'),
      activeSeq() && nSel ? h('button', { class: 'small', onclick: () => { store.batch(() => sortedWaypoints().filter((w) => ui.selected.has(w.id)).forEach((w) => appendToActive(w.id))); toast(`Added ${nSel} to "${activeSeq().name}"`); } }, `Add selected → "${activeSeq().name}"`) : null),
    ul,
  ];
}

function renumber() {
  const order = sortedWaypoints();
  if (!confirm(`Renumber all ${order.length} waypoints 1…${order.length} in the current sort order (${ui.sort})?\nDefault names like WP007 are renamed to match.`)) return;
  store.mutate((p) => {
    const byId = new Map(p.waypoints.map((w) => [w.id, w]));
    order.forEach((o, i) => {
      const w = byId.get(o.id);
      const n = i + 1;
      if (/^WP\d+$/.test(w.name)) w.name = `WP${String(n).padStart(3, '0')}`;
      w.num = n;
    });
    p.nextNum = order.length + 1;
  });
}

function seqChips(wpId) {
  return P().sequences.filter((s) => s.items.includes(wpId)).map((s) => h('span', { class: 'chip', style: { background: s.color } }, s.name));
}

function wpItem(wp) {
  const selected = ui.selected.has(wp.id);
  const editing = ui.editingId === wp.id;
  const as = activeSeq();
  const li = h('li', {
    class: 'wpitem' + (selected ? ' selected' : ''), 'data-id': wp.id,
    onclick: (e) => {
      if (e.target.closest('button, input, select, textarea, .editform')) return;
      if (e.shiftKey || e.ctrlKey || e.metaKey) { if (selected) ui.selected.delete(wp.id); else ui.selected.add(wp.id); } else ui.selected = new Set([wp.id]);
      if (!(e.shiftKey || e.ctrlKey || e.metaKey)) mapView.flyTo(wp.lat, wp.lon);
      syncMap(); renderPanel();
    },
    ondblclick: (e) => { if (!e.target.closest('.editform')) { ui.editingId = wp.id; renderPanel(); } },
  },
  h('div', { class: 'top' },
    h('input', { type: 'checkbox', checked: selected, title: 'Select', onchange: (e) => { if (e.target.checked) ui.selected.add(wp.id); else ui.selected.delete(wp.id); syncMap(); renderPanel(); } }),
    h('span', { class: 'badge' }, wp.num),
    h('span', { class: 'name' }, wp.name || h('i', { class: 'muted' }, '(no name)')),
    h('span', { class: 'actions' },
      as && h('button', { class: 'icon small', title: `Append to "${as.name}"`, onclick: () => appendToActive(wp.id) }, '⤳'),
      h('button', { class: 'icon small', title: 'Edit', onclick: () => { ui.editingId = editing ? null : wp.id; renderPanel(); } }, '✎'),
      h('button', { class: 'icon small danger-text', title: 'Delete', onclick: () => { ui.selected = new Set([wp.id]); deleteSelected(); } }, '✕'))),
  h('div', { class: 'sub' }, h('span', { class: 'mono' }, fmt(wp)), wp.desc ? ` · ${wp.desc}` : '', ' ', seqChips(wp.id)));
  if (editing) li.append(wpEditForm(wp));
  return li;
}

function wpEditForm(wp) {
  const set = (fn) => store.mutate((p) => { const w = p.waypoints.find((x) => x.id === wp.id); if (w) fn(w, p); });
  const numIn = h('input', { type: 'number', min: '0', value: wp.num, 'data-key': `num-${wp.id}`, style: { width: '90px' } });
  numIn.addEventListener('change', () => {
    const n = parseInt(numIn.value, 10);
    if (!Number.isFinite(n) || n < 0) { numIn.classList.add('invalid'); return; }
    const clash = P().waypoints.find((w) => w.num === n && w.id !== wp.id);
    if (clash) { numIn.classList.add('invalid'); toast(`Number ${n} is already used by "${clash.name}"`, true); return; }
    set((w, p) => { w.num = n; p.nextNum = Math.max(p.nextNum, n + 1); });
  });
  const coordIn = h('input', { type: 'text', class: 'mono', value: fmt(wp), 'data-key': `coord-${wp.id}`, spellcheck: 'false' });
  coordIn.addEventListener('change', () => {
    const p = parseCoordinate(coordIn.value);
    if (!p || p.error) { coordIn.classList.add('invalid'); toast(p?.error || 'Could not parse coordinate', true); return; }
    set((w) => { w.lat = p.lat; w.lon = p.lon; });
    mapView.flyTo(p.lat, p.lon);
  });
  const syms = X.GARMIN_SYMBOLS.includes(wp.sym) || !wp.sym ? X.GARMIN_SYMBOLS : [wp.sym, ...X.GARMIN_SYMBOLS];
  return h('div', { class: 'editform' },
    h('div', { class: 'grid2' },
      h('label', { class: 'f' }, 'Number', numIn),
      h('label', { class: 'f' }, 'Garmin symbol', h('select', { onchange: (e) => set((w) => { w.sym = e.target.value; }) }, syms.map((s) => opt(s, s, s === wp.sym))))),
    h('label', { class: 'f' }, 'Name', h('input', { type: 'text', value: wp.name, 'data-key': `name-${wp.id}`, onchange: (e) => set((w) => { w.name = e.target.value.trim(); }) })),
    h('label', { class: 'f' }, 'Coordinate (any format)', coordIn),
    h('label', { class: 'f' }, 'Description', h('textarea', { rows: 2, 'data-key': `desc-${wp.id}`, onchange: (e) => set((w) => { w.desc = e.target.value; }) }, wp.desc)),
    h('details', {}, h('summary', {}, 'All coordinate formats (click to copy)'),
      FORMATS.map((f) => { const s = formatLatLon(wp.lat, wp.lon, f.id); return h('div', { class: 'mono small', style: { cursor: 'copy' }, onclick: () => copyText(s) }, s); })),
    h('div', { class: 'row' }, h('button', { class: 'primary small', onclick: () => { ui.editingId = null; renderPanel(); } }, 'Done')));
}

// ---------------------------------------------------------------- Sequences panel
function panelSequences() {
  const p = P();
  const wpById = new Map(p.waypoints.map((w) => [w.id, w]));
  const out = [
    h('h3', {}, `Sequences (${p.sequences.length})`),
    h('div', { class: 'row' },
      h('button', { class: 'primary', onclick: () => { const s = store.addSequence(); ui.activeSeqId = s.id; ui.insertAt = null; renderPanel(); syncMap(); } }, '+ New sequence'),
      h('button', { onclick: () => { ui.showNewFromList = !ui.showNewFromList; renderPanel(); } }, 'New from list…')),
  ];
  if (ui.showNewFromList) out.push(newFromListForm());
  if (!p.sequences.length) out.push(h('div', { class: 'hint' }, 'A sequence is an ordered list of waypoints (a route). Create one, then press S and click waypoints on the map in order. A waypoint can appear several times.'));

  for (const s of p.sequences) {
    const { total, pts } = X.sequenceStats(s, wpById);
    const active = s.id === ui.activeSeqId;
    out.push(h('div', { class: 'seqrow' + (active ? ' active' : ''), onclick: (e) => { if (e.target.closest('button, input')) return; ui.activeSeqId = s.id; ui.insertAt = null; renderPanel(); syncMap(); } },
      h('input', { type: 'color', value: s.color, title: 'Line colour', onchange: (e) => store.mutate((pp) => { pp.sequences.find((x) => x.id === s.id).color = e.target.value; }) }),
      h('span', { class: 'name' }, s.name),
      h('span', { class: 'muted small' }, `${pts.length} pts · ${formatDistance(total)}`),
      h('input', { type: 'checkbox', checked: s.visible !== false, title: 'Show on map when not active', onchange: (e) => store.mutate((pp) => { pp.sequences.find((x) => x.id === s.id).visible = e.target.checked; }, { undo: false }) }),
      h('button', { class: 'icon small', title: 'Zoom to', onclick: () => mapView.fitPoints(pts) }, '⌖'),
      h('button', { class: 'icon small', title: 'Duplicate', onclick: () => { const c = store.addSequence(`${s.name} (copy)`, s.items); ui.activeSeqId = c.id; } }, '⧉'),
      h('button', { class: 'icon small danger-text', title: 'Delete sequence (waypoints are kept)', onclick: () => { if (confirm(`Delete sequence "${s.name}"? Waypoints are kept.`)) { store.mutate((pp) => { pp.sequences = pp.sequences.filter((x) => x.id !== s.id); }); if (ui.activeSeqId === s.id) ui.activeSeqId = P().sequences[0]?.id || null; renderPanel(); syncMap(); } } }, '✕')));
  }

  const s = activeSeq();
  if (s) out.push(...activeSeqEditor(s, wpById));
  return out;
}

function newFromListForm() {
  const ta = h('textarea', { rows: 3, 'data-key': 'nfl', placeholder: 'e.g. 1, 4, 7, 2  — or names, one per line' });
  const by = h('select', {}, opt('num', 'Resolve by number first'), opt('name', 'Resolve by name first'));
  const nm = h('input', { type: 'text', placeholder: 'Sequence name', value: `Sequence ${P().sequences.length + 1}` });
  const msg = h('div', { class: 'hint' });
  return h('div', { class: 'card sub' },
    h('div', { class: 'hint' }, 'Paste waypoint references (numbers or names), separated by commas, arrows, semicolons or new lines.'),
    ta, h('div', { class: 'row' }, nm, by,
      h('button', { class: 'primary small', onclick: () => {
        const r = I.parseSequenceRefs(ta.value, P().waypoints, by.value);
        if (!r.ids.length) { msg.className = 'err'; msg.textContent = 'No waypoints matched.'; return; }
        const seq = store.addSequence(nm.value.trim() || undefined, r.ids);
        ui.activeSeqId = seq.id; ui.showNewFromList = false;
        renderPanel(); syncMap();
        toast(`Created "${seq.name}" with ${r.ids.length} points` + (r.missing.length ? ` · not found: ${r.missing.join(', ')}` : ''), !!r.missing.length);
      } }, 'Create')), msg);
}

function activeSeqEditor(s, wpById) {
  const mut = (fn) => store.mutate((p) => fn(p.sequences.find((x) => x.id === s.id)));
  const { legs, total } = X.sequenceStats(s, wpById);
  const addIn = h('input', { type: 'text', class: 'grow', list: 'wpdatalist', placeholder: 'Add waypoint by number or name ⏎', 'data-key': 'seqadd' });
  const doAdd = () => {
    const r = I.parseSequenceRefs(addIn.value.replace(/\s+[–-]\s+.*$/, ''), P().waypoints);
    if (!r.ids.length) { addIn.classList.add('invalid'); return; }
    store.batch(() => r.ids.forEach((id) => appendToActive(id)));
    if (r.missing.length) toast(`Not found: ${r.missing.join(', ')}`, true);
  };
  addIn.addEventListener('keydown', (e) => e.key === 'Enter' && doAdd());
  const datalist = h('datalist', { id: 'wpdatalist' }, sortedWaypoints().map((w) => h('option', { value: `${w.num} – ${w.name}` })));

  const ul = h('ul', { class: 'seqitems' });
  let dragFrom = null;
  let li = 0;
  s.items.forEach((id, idx) => {
    const w = wpById.get(id);
    if (!w) return;
    const leg = legs[li++];
    const item = h('li', { class: 'seqitem' + (ui.insertAt === idx + 1 ? ' insertpoint' : ''), draggable: 'true', 'data-idx': idx },
      h('span', { class: 'handle', title: 'Drag to reorder' }, '⋮⋮'),
      h('span', { class: 'pos' }, idx + 1),
      h('span', { class: 'badge' }, w.num),
      h('span', { class: 'nm', title: fmt(w), onclick: () => mapView.flyTo(w.lat, w.lon), style: { cursor: 'pointer' } }, w.name),
      h('span', { class: 'leg', title: 'Distance and bearing from previous point' }, idx === 0 ? 'start' : `${formatDistance(leg.m)} ${Math.round(leg.bearing).toString().padStart(3, '0')}°`),
      h('button', { class: 'icon small', title: 'Move up', disabled: idx === 0, onclick: () => mut((q) => { [q.items[idx - 1], q.items[idx]] = [q.items[idx], q.items[idx - 1]]; }) }, '↑'),
      h('button', { class: 'icon small', title: 'Move down', disabled: idx === s.items.length - 1, onclick: () => mut((q) => { [q.items[idx + 1], q.items[idx]] = [q.items[idx], q.items[idx + 1]]; }) }, '↓'),
      h('button', { class: 'icon small', title: 'Insert new points after this one (click again for end)', onclick: () => { ui.insertAt = ui.insertAt === idx + 1 ? null : idx + 1; renderPanel(); } }, '⤓'),
      h('button', { class: 'icon small danger-text', title: 'Remove from sequence', onclick: () => { mut((q) => q.items.splice(idx, 1)); if (ui.insertAt !== null && ui.insertAt > idx) ui.insertAt--; } }, '✕'));
    item.addEventListener('dragstart', (e) => { dragFrom = idx; item.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(idx)); });
    item.addEventListener('dragend', () => item.classList.remove('dragging'));
    item.addEventListener('dragover', (e) => {
      if (dragFrom === null) return;
      e.preventDefault();
      const r = item.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      item.classList.toggle('dropafter', after); item.classList.toggle('dropbefore', !after);
    });
    item.addEventListener('dragleave', () => item.classList.remove('dropafter', 'dropbefore'));
    item.addEventListener('drop', (e) => {
      e.preventDefault(); e.stopPropagation();
      const r = item.getBoundingClientRect();
      let to = idx + (e.clientY > r.top + r.height / 2 ? 1 : 0);
      const from = dragFrom; dragFrom = null;
      if (from === null || from === to || from + 1 === to) { renderPanel(); return; }
      mut((q) => { const [x] = q.items.splice(from, 1); if (to > from) to--; q.items.splice(to, 0, x); });
    });
    ul.append(item);
  });

  return [
    h('h3', {}, 'Active sequence'),
    h('div', { class: 'row' }, h('input', { type: 'text', class: 'grow', value: s.name, 'data-key': `seqname-${s.id}`, onchange: (e) => mut((q) => { q.name = e.target.value.trim() || q.name; }) })),
    h('div', { class: 'row' }, addIn, datalist, h('button', { onclick: doAdd }, 'Add')),
    h('div', { class: 'hint' }, ui.insertAt === null
      ? 'Press S (Build sequence) and click markers on the map to append them. ⤓ sets the insert point. Drag ⋮⋮ to reorder.'
      : h('span', {}, `New points are inserted at position ${ui.insertAt + 1}. `, h('button', { class: 'small', onclick: () => { ui.insertAt = null; renderPanel(); } }, 'Append to end instead'))),
    ul,
    s.items.length ? h('div', { class: 'total' }, `Total ${formatDistance(total)} · ${s.items.length} points`) : h('div', { class: 'hint' }, 'Empty sequence.'),
    h('div', { class: 'row' },
      h('button', { class: 'small', disabled: s.items.length < 2, onclick: () => mut((q) => q.items.reverse()) }, 'Reverse'),
      h('button', { class: 'small', disabled: s.items.length < 2, title: 'Append the first point again to close a loop', onclick: () => mut((q) => q.items.push(q.items[0])) }, 'Close loop'),
      h('button', { class: 'small', disabled: !s.items.length, onclick: () => { const pts = s.items.map((id) => wpById.get(id)).filter(Boolean); ui.selected = new Set(pts.map((w) => w.id)); syncMap(); toast(`Selected ${ui.selected.size} waypoints`); } }, 'Select its waypoints'),
      h('button', { class: 'small danger-text', disabled: !s.items.length, onclick: () => { if (confirm('Remove all points from this sequence?')) mut((q) => { q.items = []; }); ui.insertAt = null; } }, 'Clear')),
  ];
}

// ---------------------------------------------------------------- Export panel
function wpExportList() {
  const e = settings.wpExport;
  let list = [...P().waypoints].sort((a, b) => a.num - b.num);
  if (e.scope === 'used') { const used = new Set(seqExportList().flatMap((s) => s.items)); list = list.filter((w) => used.has(w.id)); }
  if (e.scope === 'selected') list = list.filter((w) => ui.selected.has(w.id));
  return list;
}
function seqExportList() {
  const w = settings.seqExport.which;
  if (w === 'all' || !Array.isArray(w)) return P().sequences;
  return P().sequences.filter((s) => w.includes(s.id));
}

function genWaypoints() {
  const e = settings.wpExport;
  const list = wpExportList();
  const base = `${safeFile(P().name)}-waypoints`;
  if (e.kind === 'gpx') return { text: X.waypointsGPX(list, { nameMode: e.gpxName, title: `${P().name} waypoints` }), file: `${base}.gpx`, mime: 'application/gpx+xml' };
  return { text: X.waypointsText(list, e.text, appOpts()), file: `${base}.${e.ext || 'txt'}`, mime: 'text/plain' };
}
function genSequences() {
  const e = settings.seqExport;
  const seqs = seqExportList();
  const base = `${safeFile(P().name)}-sequences`;
  if (e.kind === 'gpx_route' || e.kind === 'gpx_track') {
    return { text: X.sequencesGPX(seqs, P().waypoints, { as: e.kind === 'gpx_track' ? 'track' : 'route', nameMode: e.gpxName, includeWaypoints: e.includeWpts, title: `${P().name} sequences` }), file: `${base}.gpx`, mime: 'application/gpx+xml' };
  }
  return { text: X.sequencesText(seqs, P().waypoints, e.text, appOpts()), file: `${base}.${e.ext || 'txt'}`, mime: 'text/plain' };
}

function seg(options, value, onpick) {
  return h('span', { class: 'seg' }, options.map(([v, label]) => h('button', { class: v === value ? 'on' : '', onclick: () => onpick(v) }, label)));
}

function previewBox(gen) {
  const pre = h('div', { class: 'preview' });
  const info = h('div', { class: 'small muted' });
  const refresh = () => {
    try {
      const r = gen();
      const lines = r.text.split('\n');
      pre.textContent = lines.slice(0, 400).join('\n') + (lines.length > 400 ? `\n… (${lines.length - 400} more lines)` : '');
      pre.style.color = '';
      info.textContent = `${r.file} · ${lines.length} lines · ${new Blob([r.text]).size} bytes`;
    } catch (err) {
      pre.textContent = err.message;
      pre.style.color = '#ff8787';
      info.textContent = '';
    }
  };
  refresh();
  const actions = h('div', { class: 'row' },
    h('button', { class: 'primary', onclick: () => { try { const r = gen(); download(r.file, r.text, r.mime); } catch (err) { toast(err.message, true); } } }, '⬇ Download'),
    h('button', { onclick: () => { try { copyText(gen().text); } catch (err) { toast(err.message, true); } } }, 'Copy'),
    info);
  return { node: h('div', {}, pre, actions), refresh };
}

function textCfgEditor(kind, cfg, refresh) {
  // kind: 'wp' | 'seq'
  const builtins = kind === 'wp' ? X.WP_TEXT_PRESETS : X.SEQ_TEXT_PRESETS;
  const users = settings.userPresets[kind] || {};
  const changed = () => { saveSettings(); refresh(); };
  const field = (label, key, { area = false, rows = 2, mono = true } = {}) => {
    const attrs = { 'data-key': `${kind}-${key}`, class: mono ? 'mono' : '', spellcheck: 'false', oninput: (e) => { cfg[key] = e.target.value; changed(); } };
    return h('label', { class: 'f' }, label, area ? h('textarea', { ...attrs, rows }, cfg[key] ?? '') : h('input', { type: 'text', ...attrs, value: cfg[key] ?? '' }));
  };
  const presetSel = h('select', { class: 'grow', onchange: (e) => {
    const v = e.target.value;
    if (!v) return;
    const [src, name] = v.split('::');
    const preset = src === 'b' ? builtins[name] : users[name];
    if (preset) { Object.assign(cfg, structuredClone(preset)); saveSettings(); renderPanel(); }
  } }, opt('', 'Load preset…'), h('optgroup', { label: 'Built-in' }, Object.keys(builtins).map((n) => opt(`b::${n}`, n))),
  Object.keys(users).length ? h('optgroup', { label: 'Saved' }, Object.keys(users).map((n) => opt(`u::${n}`, n))) : null);

  const rulesBox = h('div', {});
  const renderRules = () => {
    rulesBox.replaceChildren(...(cfg.rules || []).map((r, i) => h('div', { class: 'rule' },
      h('input', { type: 'checkbox', checked: r.enabled !== false, title: 'Enabled', onchange: (e) => { r.enabled = e.target.checked; changed(); } }),
      h('input', { type: 'text', value: r.find, placeholder: 'find (regex)', 'data-key': `${kind}-rf-${i}`, spellcheck: 'false', oninput: (e) => { r.find = e.target.value; changed(); } }),
      h('input', { type: 'text', value: r.replace, placeholder: 'replace ($1, $<name>, \\n)', 'data-key': `${kind}-rr-${i}`, spellcheck: 'false', oninput: (e) => { r.replace = e.target.value; changed(); } }),
      h('input', { type: 'text', value: r.flags ?? 'gm', title: 'flags: g i m s u', 'data-key': `${kind}-rfl-${i}`, oninput: (e) => { r.flags = e.target.value; changed(); } }),
      h('button', { class: 'icon small danger-text', onclick: () => { cfg.rules.splice(i, 1); changed(); renderRules(); } }, '✕'))));
  };
  renderRules();

  const fieldsTable = (title, rows) => [h('tr', {}, h('td', { colspan: 2, style: { color: '#555', fontWeight: 600, paddingTop: '6px' } }, title)), ...rows.map(([k, d]) => h('tr', {}, h('td', {}, k === '…' ? '…' : `{${k}}`), h('td', {}, d)))];

  return h('div', { class: 'card sub' },
    h('div', { class: 'row' }, presetSel,
      h('button', { class: 'small', onclick: () => { const n = prompt('Save current settings as preset named:'); if (!n) return; settings.userPresets[kind] = { ...users, [n]: structuredClone(cfg) }; saveSettings(); renderPanel(); toast(`Preset "${n}" saved`); } }, 'Save as preset'),
      Object.keys(users).length ? h('button', { class: 'small danger-text', onclick: () => { const n = prompt(`Delete which saved preset?\n${Object.keys(users).join('\n')}`); if (n && users[n]) { delete users[n]; saveSettings(); renderPanel(); } } }, 'Delete preset…') : null),
    kind === 'seq' ? h('div', { class: 'row' }, h('span', { class: 'small muted' }, 'Reference waypoints by'),
      seg([['num', 'Number'], ['name', 'Name'], ['coord', 'Coordinates']], cfg.refMode, (v) => { cfg.refMode = v; saveSettings(); renderPanel(); })) : null,
    h('label', { class: 'f' }, 'Coordinate format for {coord} / {ref}',
      h('select', { onchange: (e) => { cfg.coordFormat = e.target.value || null; changed(); } },
        opt('', `Same as display (${settings.coordFormat})`, !cfg.coordFormat), FORMATS.map((f) => opt(f.id, f.label, f.id === cfg.coordFormat)))),
    field('Header (before everything)', 'header'),
    kind === 'wp'
      ? [field('Record template (one per waypoint)', 'template', { area: true }), field('Record separator', 'separator')]
      : [field('Sequence template ({items} = the joined items)', 'seqTemplate', { area: true }), field('Item template (one per point)', 'itemTemplate', { area: true }),
        h('div', { class: 'grid2' }, field('Item separator', 'itemSeparator'), field('Sequence separator', 'seqSeparator'))],
    field('Footer (after everything)', 'footer'),
    kind === 'wp' ? field('Only waypoints matching regex (name, number or description; empty = all)', 'filter') : null,
    h('div', { class: 'small muted', style: { marginTop: '8px' } }, 'Regex find & replace on the output (applied in order, JavaScript syntax):'),
    rulesBox,
    h('button', { class: 'small', onclick: () => { cfg.rules = cfg.rules || []; cfg.rules.push({ find: '', replace: '', flags: 'gm', enabled: true }); renderRules(); } }, '+ Add regex rule'),
    h('details', {}, h('summary', {}, 'Placeholder reference'),
      h('div', { class: 'hint' }, 'Write \\n for newline and \\t for tab. {{ and }} produce literal braces. Modifiers chain with |, e.g. {name:upper|14}. Text modifiers: upper, lower, trim, nospace, csv, xml, json, or a number (max length). For numbers, {num:03} zero-pads and {lat:5} sets decimals.'),
      h('table', { class: 'ref' }, fieldsTable('Waypoint', X.WAYPOINT_FIELDS), kind === 'seq' ? [fieldsTable('Sequence', X.SEQ_FIELDS), fieldsTable('Item', X.ITEM_FIELDS)] : null)));
}

function panelExport() {
  const we = settings.wpExport, se = settings.seqExport;
  const wpPrev = previewBox(genWaypoints);
  const seqPrev = previewBox(genSequences);
  const nWp = wpExportList().length;

  const wpSection = [
    h('h3', {}, 'Waypoints file'),
    h('div', { class: 'row' }, seg([['gpx', 'GPX (Garmin)'], ['text', 'Text / template']], we.kind, (v) => { we.kind = v; saveSettings(); renderPanel(); })),
    h('div', { class: 'row' }, h('span', { class: 'small muted' }, 'Include'),
      h('select', { onchange: (e) => { we.scope = e.target.value; saveSettings(); renderPanel(); } },
        opt('all', `All waypoints (${P().waypoints.length})`, we.scope === 'all'),
        opt('used', 'Only those used in the exported sequences', we.scope === 'used'),
        opt('selected', `Selected on map (${ui.selected.size})`, we.scope === 'selected')),
      h('span', { class: 'small muted' }, `→ ${nWp}`)),
  ];
  if (we.kind === 'gpx') {
    wpSection.push(h('div', { class: 'row' }, h('span', { class: 'small muted' }, 'GPX <name> ='),
      seg([['name', 'Name'], ['num', 'Number'], ['num_name', '001 Name']], we.gpxName, (v) => { we.gpxName = v; saveSettings(); renderPanel(); })),
    h('div', { class: 'hint' }, 'GPX 1.1 with <wpt>, <name>, <desc>, <sym>. Copy to the Garmin\'s Garmin/GPX/ folder (USB), or import with Garmin BaseCamp / Explore. Keep names short and unique; older devices truncate long names.'));
  } else {
    wpSection.push(textCfgEditor('wp', we.text, wpPrev.refresh),
      h('div', { class: 'row' }, h('span', { class: 'small muted' }, 'File extension'),
        h('select', { onchange: (e) => { we.ext = e.target.value; saveSettings(); wpPrev.refresh(); } }, ['txt', 'csv', 'tsv', 'md', 'json', 'xml'].map((x) => opt(x, `.${x}`, x === we.ext)))));
  }
  wpSection.push(wpPrev.node);

  const which = se.which === 'all' || !Array.isArray(se.which) ? null : new Set(se.which);
  const seqSection = [
    h('h3', {}, 'Sequences file'),
    h('div', { class: 'row' }, seg([['gpx_route', 'GPX routes'], ['gpx_track', 'GPX tracks'], ['text', 'Text / template']], se.kind, (v) => { se.kind = v; saveSettings(); renderPanel(); })),
    h('div', { class: 'card sub' }, h('div', { class: 'small muted' }, 'Sequences to export'),
      P().sequences.length ? P().sequences.map((s) => h('label', { class: 'inline', style: { marginRight: '12px' } },
        h('input', { type: 'checkbox', checked: !which || which.has(s.id), onchange: (e) => {
          const cur = new Set(which || P().sequences.map((x) => x.id));
          if (e.target.checked) cur.add(s.id); else cur.delete(s.id);
          se.which = cur.size === P().sequences.length ? 'all' : [...cur];
          saveSettings(); renderPanel();
        } }), h('span', { class: 'chip', style: { background: s.color, width: '10px', height: '10px', padding: '0' } }), s.name)) : h('span', { class: 'hint' }, ' No sequences yet.')),
  ];
  if (se.kind !== 'text') {
    seqSection.push(
      h('div', { class: 'row' }, h('span', { class: 'small muted' }, 'Point <name> ='),
        seg([['name', 'Name'], ['num', 'Number'], ['num_name', '001 Name']], se.gpxName, (v) => { se.gpxName = v; saveSettings(); renderPanel(); })),
      h('label', { class: 'inline' }, h('input', { type: 'checkbox', checked: se.includeWpts, onchange: (e) => { se.includeWpts = e.target.checked; saveSettings(); seqPrev.refresh(); } }), 'Also include the waypoints (<wpt>) in this file'),
      h('div', { class: 'hint' }, se.kind === 'gpx_route'
        ? 'Routes (<rte>) are what Garmin handhelds (eTrex, GPSMAP, Montana…) use for point-to-point navigation. Route point names match the waypoint names, so the device links them. Many devices limit routes to 50–250 points.'
        : 'Tracks (<trk>) suit watches and devices that follow a line ("courses"), and devices without route support.'));
  } else {
    seqSection.push(textCfgEditor('seq', se.text, seqPrev.refresh),
      h('div', { class: 'row' }, h('span', { class: 'small muted' }, 'File extension'),
        h('select', { onchange: (e) => { se.ext = e.target.value; saveSettings(); seqPrev.refresh(); } }, ['txt', 'csv', 'tsv', 'md', 'json', 'xml'].map((x) => opt(x, `.${x}`, x === se.ext)))));
  }
  seqSection.push(seqPrev.node);

  return [
    ...wpSection,
    ...seqSection,
    h('h3', {}, 'Project backup'),
    h('div', { class: 'row' },
      h('button', { onclick: () => download(`${safeFile(P().name)}.waypoints-project.json`, JSON.stringify(P(), null, 1), 'application/json') }, '⬇ Project JSON'),
      h('span', { class: 'hint' }, `Projects are saved automatically to data/projects/${P().name}.json`)),
  ];
}

// ---------------------------------------------------------------- Import panel
async function handleFile(file) {
  const text = await file.text();
  setTab('import');
  if (/\.gpx$/i.test(file.name) || /<gpx[\s>]/i.test(text.slice(0, 2000))) {
    try {
      ui.imp.gpx = I.parseGPX(text);
      ui.imp.gpxFile = file.name;
    } catch (err) { toast(`${file.name}: ${err.message}`, true); }
    renderPanel();
    return;
  }
  if (/\.json$/i.test(file.name)) {
    try {
      const obj = JSON.parse(text);
      if (!Array.isArray(obj.waypoints)) throw new Error('not a GPS Sequence Planner project');
      const base = String(obj.name || file.name.replace(/\..*$/, '')).replace(/[^\w äöåÄÖÅ().-]/g, '_').slice(0, 60) || 'imported';
      const list = (await store.listProjects()).map((p) => p.name);
      let name = base, i = 2;
      while (list.includes(name)) name = `${base} (${i++})`;
      if (!confirm(`Open "${file.name}" as a new project "${name}"?`)) return;
      await store.flush();
      await api.put(`/api/projects/${encodeURIComponent(name)}`, normalizeProject(obj, name));
      await store.open(name);
      await refreshProjectSelect();
      toast(`Opened project "${name}"`);
    } catch (err) { toast(`${file.name}: ${err.message}`, true); }
    return;
  }
  ui.imp.text = text;
  renderPanel();
}

function importParsedPoints(rows) {
  const ok = rows.filter((r) => !r.error);
  if (!ok.length) return;
  const items = ok.map((r) => ({ lat: r.lat, lon: r.lon, name: r.name, desc: r.desc, sym: r.sym || undefined, num: ui.imp.keepNums ? r.num : undefined }));
  let added;
  store.batch(() => {
    added = store.addWaypointsBulk(items);
    if (ui.imp.makeSeq) ui.activeSeqId = store.addSequence(ui.imp.seqName || 'Imported', added.map((w) => w.id)).id;
  });
  ui.selected = new Set(added.map((w) => w.id));
  mapView.fitPoints(added);
  syncMap();
  toast(`Imported ${added.length} waypoints`);
}

function importGPX() {
  const g = ui.imp.gpx, o = ui.imp.gpxOpts;
  let nW = 0, nS = 0;
  const pts = [];
  store.mutate((p) => {
    const used = new Set(p.waypoints.map((w) => w.num));
    const findOrCreate = (pt) => {
      const ex = p.waypoints.find((w) => (w.name === pt.name && distance(w.lat, w.lon, pt.lat, pt.lon) < 10) || distance(w.lat, w.lon, pt.lat, pt.lon) < 0.5);
      if (ex) return ex;
      while (used.has(p.nextNum)) p.nextNum++;
      const num = p.nextNum++;
      used.add(num);
      const wp = { id: crypto.randomUUID?.() || String(Math.random()).slice(2), num, name: pt.name || `WP${String(num).padStart(3, '0')}`, desc: pt.desc || '', sym: pt.sym || 'Flag, Blue', lat: pt.lat, lon: pt.lon };
      p.waypoints.push(wp);
      nW++;
      return wp;
    };
    if (o.wpts) g.waypoints.forEach((pt) => pts.push(findOrCreate(pt)));
    const addSeq = (r, i, kind) => {
      const items = r.points.map((pt) => findOrCreate(pt).id);
      if (!items.length) return;
      p.sequences.push({ id: crypto.randomUUID?.() || String(Math.random()).slice(2), name: r.name || `${kind} ${i + 1}`, color: ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4'][p.sequences.length % 5], items, visible: true });
      pts.push(...r.points);
      nS++;
    };
    if (o.routes) g.routes.forEach((r, i) => addSeq(r, i, 'Route'));
    if (o.tracks) g.tracks.forEach((r, i) => addSeq(r, i, 'Track'));
  });
  ui.imp.gpx = null;
  if (pts.length) mapView.fitPoints(pts);
  toast(`Imported ${nW} new waypoints and ${nS} sequences`);
}

function panelImport() {
  const im = ui.imp;
  const out = [
    h('h3', {}, 'Import a file'),
    h('div', { class: 'row' }, h('input', { type: 'file', accept: '.gpx,.txt,.csv,.tsv,.json,.md', onchange: (e) => e.target.files[0] && handleFile(e.target.files[0]) })),
    h('div', { class: 'hint' }, 'GPX (waypoints, routes, tracks), text/CSV (goes to the box below), or a project JSON backup. Files can also be dropped anywhere on the window.'),
  ];
  if (im.gpx) {
    const g = im.gpx;
    const trackPts = g.tracks.reduce((a, t) => a + t.points.length, 0);
    out.push(h('div', { class: 'card' },
      h('b', {}, im.gpxFile),
      h('div', {}, h('label', { class: 'inline' }, h('input', { type: 'checkbox', checked: im.gpxOpts.wpts, onchange: (e) => { im.gpxOpts.wpts = e.target.checked; } }), `${g.waypoints.length} waypoints`)),
      h('div', {}, h('label', { class: 'inline' }, h('input', { type: 'checkbox', checked: im.gpxOpts.routes, onchange: (e) => { im.gpxOpts.routes = e.target.checked; } }), `${g.routes.length} routes → sequences`)),
      h('div', {}, h('label', { class: 'inline' }, h('input', { type: 'checkbox', checked: im.gpxOpts.tracks, onchange: (e) => { im.gpxOpts.tracks = e.target.checked; } }), `${g.tracks.length} tracks → sequences (${trackPts} points, each becomes a waypoint)`)),
      h('div', { class: 'hint' }, 'Points that match an existing waypoint (same name within 10 m) are reused instead of duplicated.'),
      h('div', { class: 'row' }, h('button', { class: 'primary', onclick: importGPX }, 'Import'), h('button', { onclick: () => { im.gpx = null; renderPanel(); } }, 'Cancel'))));
  }

  const previewBoxEl = h('div', {});
  const importBtn = h('button', { class: 'primary' }, 'Import');
  let rows = [];
  const refresh = () => {
    try {
      rows = !im.text.trim() ? [] : im.mode === 'regex' ? I.parseTextRegex(im.text, im.regex, im.flags) : I.parseTextAuto(im.text);
    } catch (err) {
      previewBoxEl.replaceChildren(h('div', { class: 'err' }, `Regex error: ${err.message}`));
      importBtn.disabled = true;
      return;
    }
    const good = rows.filter((r) => !r.error).length;
    importBtn.textContent = `Import ${good} waypoint${good === 1 ? '' : 's'}`;
    importBtn.disabled = !good;
    if (!rows.length) { previewBoxEl.replaceChildren(h('div', { class: 'hint' }, im.text.trim() ? 'Nothing matched.' : '')); return; }
    previewBoxEl.replaceChildren(h('table', { class: 'imp' },
      h('tr', {}, h('th', {}, 'Line'), h('th', {}, '#'), h('th', {}, 'Name'), h('th', {}, 'Coordinate')),
      rows.slice(0, 300).map((r) => r.error
        ? h('tr', { class: 'bad' }, h('td', {}, r.line), h('td', { colspan: 3 }, `${r.error}: ${String(r.text).slice(0, 60)}`))
        : h('tr', {}, h('td', {}, r.line), h('td', {}, r.num ?? ''), h('td', {}, r.name || ''), h('td', { class: 'mono' }, formatLatLon(r.lat, r.lon, settings.coordFormat))))),
    rows.length > 300 ? h('div', { class: 'hint' }, `… and ${rows.length - 300} more`) : '');
  };
  importBtn.onclick = () => importParsedPoints(rows);

  const examples = {
    'num name coord': '^(?<num>\\d+)\\s+(?<name>.+?)\\s+(?<coord>[NS]?\\s*\\d.*)$',
    'name;lat;lon (CSV)': '^(?<name>[^;,\\t]*)[;,\\t]\\s*(?<lat>-?\\d+[.,]\\d+)[;,\\t]\\s*(?<lon>-?\\d+[.,]\\d+)',
    'lat,lon,name': '^\\s*(?<lat>-?\\d+\\.\\d+)\\s*,\\s*(?<lon>-?\\d+\\.\\d+)\\s*,\\s*(?<name>.*)$',
    'Garmin N60 10.191 E24 56.303 name': '(?<coord>[NS]\\s*\\d+°?\\s*[\\d.]+\'?\\s*[EW]\\s*\\d+°?\\s*[\\d.]+\'?)\\s*(?<name>.*)$',
    'TM35FIN: name N E': '^(?<name>.+?)\\s+(?<coord>\\d{7}\\s+\\d{6})\\s*$',
    'Packed parts: N614039 E0242125 name': '(?<lat_h>[NS])(?<lat_deg>\\d{2})(?<lat_min>\\d{2})(?<lat_sec>\\d{2})\\s*(?<lon_h>[EW])(?<lon_deg>\\d{3})(?<lon_min>\\d{2})(?<lon_sec>\\d{2})\\s*(?<name>.*)$',
    'DMS parts in columns (num;name;N;61;40;39;E;024;21;25)': '^(?<num>\\d+);(?<name>[^;]*);(?<lat_h>[NS]);(?<lat_deg>\\d+);(?<lat_min>\\d+);(?<lat_sec>[\\d.,]+);(?<lon_h>[EW]);(?<lon_deg>\\d+);(?<lon_min>\\d+);(?<lon_sec>[\\d.,]+)\\s*$',
    'Any decimal pair anywhere': '(?<lat>-?\\d{1,2}\\.\\d{3,})[,;\\s]+(?<lon>-?\\d{1,3}\\.\\d{3,})',
  };

  out.push(
    h('h3', {}, 'Paste text'),
    h('textarea', { rows: 8, 'data-key': 'imptext', placeholder: 'One waypoint per line, e.g.\n1 Parking 60.2931 24.5574\n2 Lake shore N60° 18.050\' E24° 34.120\'\n3 Hut 35VLG 74512 88231\nCampfire N 6688812 E 374002', value: im.text, oninput: (e) => { im.text = e.target.value; refresh(); } }),
    h('div', { class: 'row' }, h('span', { class: 'small muted' }, 'Parse with'),
      seg([['auto', 'Auto-detect'], ['regex', 'Regex']], im.mode, (v) => { im.mode = v; renderPanel(); })));
  if (im.mode === 'regex') {
    out.push(
      h('label', { class: 'f' }, 'Regex with named groups: (?<coord>…), or (?<lat>…) + (?<lon>…), or the parts (?<lat_h>…) (?<lat_deg>…) (?<lat_min>…) (?<lat_sec>…) and the same for lon_; optional (?<name>…) (?<num>…) (?<desc>…) (?<sym>…)',
        h('input', { type: 'text', class: 'mono', value: im.regex, 'data-key': 'impregex', spellcheck: 'false', oninput: (e) => { im.regex = e.target.value; refresh(); } })),
      h('div', { class: 'row' },
        h('span', { class: 'small muted' }, 'Flags'), h('input', { type: 'text', value: im.flags, style: { width: '60px' }, 'data-key': 'impflags', oninput: (e) => { im.flags = e.target.value; refresh(); } }),
        h('select', { class: 'grow', onchange: (e) => { if (e.target.value) { im.regex = examples[e.target.value]; renderPanel(); } } }, opt('', 'Example patterns…'), Object.keys(examples).map((k) => opt(k, k)))));
  } else {
    out.push(h('div', { class: 'hint' }, 'Auto-detect finds a coordinate in each line (any supported format). Text before it becomes the name; a leading number becomes the waypoint number.'));
  }
  out.push(
    h('div', { class: 'row' },
      h('label', { class: 'inline' }, h('input', { type: 'checkbox', checked: im.keepNums, onchange: (e) => { im.keepNums = e.target.checked; } }), 'Keep numbers from text (if free)'),
      h('label', { class: 'inline' }, h('input', { type: 'checkbox', checked: im.makeSeq, onchange: (e) => { im.makeSeq = e.target.checked; renderPanel(); } }), 'Also create a sequence in this order')),
    im.makeSeq ? h('div', { class: 'row' }, h('input', { type: 'text', value: im.seqName, placeholder: 'Sequence name', oninput: (e) => { im.seqName = e.target.value; } })) : null,
    h('div', { class: 'row' }, importBtn, h('button', { onclick: () => { im.text = ''; renderPanel(); } }, 'Clear')),
    previewBoxEl);
  refresh();
  return out;
}

// ---------------------------------------------------------------- Settings panel
function panelSettings() {
  const out = [];
  const baseSel = h('select', { class: 'grow', onchange: (e) => applyBase(e.target.value) });
  fillBaseSelect(baseSel);
  out.push(
    h('h3', {}, 'Map'),
    h('label', { class: 'f' }, 'Base map', baseSel),
    h('div', { class: 'grid2' },
      h('label', { class: 'f' }, 'Map label language (offline map)', h('select', { onchange: (e) => { settings.lang = e.target.value; saveSettings(); applyBase(settings.base); } },
        [['fi', 'Suomi'], ['sv', 'Svenska'], ['en', 'English'], ['de', 'Deutsch'], ['ru', 'Русский']].map(([v, l]) => opt(v, l, v === settings.lang)))),
      h('label', { class: 'f' }, 'Waypoint labels', h('label', { class: 'inline' }, h('input', { type: 'checkbox', checked: settings.showLabels, onchange: (e) => { settings.showLabels = e.target.checked; saveSettings(); syncMap(); } }), 'Show names (L)'))),
  );
  const maps = status.maps || [];
  out.push(h('div', { class: 'card sub' },
    h('b', {}, 'Offline maps (data/maps/)'),
    maps.length
      ? maps.map((m) => h('div', { class: 'small' }, `${m.name} — ${(m.size / 1e6).toFixed(0)} MB${m.parts > 1 ? ` (${m.parts} parts)` : ''}`, m.meta?.build ? ` · OSM build ${m.meta.build.replace('.pmtiles', '')} · z0–${m.meta.maxzoom}` : ''))
      : h('div', { class: 'small' }, 'None installed. Put the release files (finland.pmtiles.001, .002 …) into ', h('code', {}, status.maps_dir || 'data/maps/'), ' or run ', h('code', {}, 'python3 setup_offline.py'), ', then restart the server.'),
    (status.map_problems || []).map((p) => h('div', { class: 'err' }, p)),
    h('div', { class: 'hint' }, 'Update the map any time by re-running the setup command. Map data © OpenStreetMap contributors (ODbL), tiles by Protomaps.')));

  out.push(
    h('h3', {}, 'Coordinates'),
    h('div', { class: 'grid2' },
      h('label', { class: 'f' }, 'Display format', h('select', { onchange: (e) => { settings.coordFormat = e.target.value; $('#coordFormat').value = e.target.value; saveSettings(); renderPanel(); } }, FORMATS.map((f) => opt(f.id, f.label, f.id === settings.coordFormat)))),
      h('label', { class: 'f' }, 'UTM zone', h('select', { onchange: (e) => { settings.utmZone = +e.target.value; saveSettings(); renderPanel(); } },
        opt('0', 'Automatic', !settings.utmZone), [33, 34, 35, 36, 37].map((z) => opt(String(z), `Force zone ${z}`, settings.utmZone === z))))),
    h('div', { class: 'hint' }, 'ETRS-TM35FIN is the Finnish national grid (on Maanmittauslaitos maps); it is UTM zone 35 extended over all of Finland. Garmin devices default to degrees and decimal minutes (hddd°mm.mmm\').'));

  // MML key
  const keyIn = h('input', { type: 'password', class: 'grow', placeholder: status.mml_key_set ? '•••••• (set)' : 'API key', autocomplete: 'off' });
  out.push(
    h('h3', {}, 'Online layers (optional)'),
    h('div', { class: 'hint' }, 'Topographic and satellite/aerial raster layers need internet the first time. Every tile you view is cached in data/tilecache/ and keeps working offline. Maanmittauslaitos (National Land Survey of Finland) maps and aerial photos need a free API key from maanmittauslaitos.fi.'),
    h('div', { class: 'row' }, h('span', { class: 'small muted' }, 'MML API key'), keyIn,
      h('button', { onclick: async () => {
        try { await api.put('/api/config', { mml_api_key: keyIn.value.trim() }); status = await api.get('/api/status'); mapView.status = status; fillBaseSelect($('#baseSelect')); renderPanel(); toast('Saved. MML layers are now in the Map list.'); } catch (err) { toast(err.message, true); }
      } }, 'Save')));

  // Prefetch
  const pf = ui.prefetch;
  const layers = (status.layers || []).filter((l) => l.prefetch && l.available);
  if (layers.length) {
    if (!layers.find((l) => l.id === pf.layer)) pf.layer = layers[0].id;
    const z = Math.round(mapView.map.getZoom());
    if (pf.minz === null) { pf.minz = Math.max(0, z - 2); pf.maxz = Math.min(17, z + 3); }
    const est = h('span', { class: 'small muted' }, pf.estimate ?? '');
    const prog = h('div', { class: 'progress' }, h('div', {}));
    const progText = h('div', { class: 'small muted' });
    const poll = async () => {
      try {
        const s = await api.get('/api/prefetch');
        prog.firstChild.style.width = s.total ? `${(100 * s.done) / s.total}%` : '0';
        progText.textContent = s.total ? `${s.layer}: ${s.done}/${s.total} tiles (${s.cached} already cached, ${s.failed} failed)${s.running ? '' : ' — finished'}` : '';
        clearTimeout(pf.timer);
        if (s.running) pf.timer = setTimeout(poll, 1000);
      } catch { /* ignore */ }
    };
    const body = () => ({ layer: pf.layer, bbox: mapView.bounds(), minzoom: pf.minz, maxzoom: pf.maxz });
    out.push(h('div', { class: 'card sub' },
      h('b', {}, 'Download a raster layer for the current map view'),
      h('div', { class: 'row' },
        h('select', { class: 'grow', onchange: (e) => { pf.layer = e.target.value; } }, layers.map((l) => opt(l.id, l.name, l.id === pf.layer))),
        'zoom', h('input', { type: 'number', min: 0, max: 19, value: pf.minz, style: { width: '56px' }, onchange: (e) => { pf.minz = +e.target.value; } }),
        '–', h('input', { type: 'number', min: 0, max: 19, value: pf.maxz, style: { width: '56px' }, onchange: (e) => { pf.maxz = +e.target.value; } })),
      h('div', { class: 'row' },
        h('button', { class: 'small', onclick: async () => { try { const r = await api.post('/api/prefetch', { ...body(), dry_run: true }); pf.estimate = `${r.tiles} tiles${r.tiles > r.cap ? ` (over the ${r.cap} limit: zoom in or lower max zoom)` : ''}`; est.textContent = pf.estimate; } catch (err) { toast(err.message, true); } } }, 'Estimate'),
        h('button', { class: 'small primary', onclick: async () => { try { const r = await api.post('/api/prefetch', body()); toast(`Downloading ${r.tiles} tiles…`); poll(); } catch (err) { toast(err.message, true); } } }, 'Download'),
        h('button', { class: 'small', onclick: async () => { await api.del('/api/prefetch'); poll(); } }, 'Cancel'),
        est),
      prog, progText,
      h('div', { class: 'hint' }, 'Only for layers whose terms allow it (Esri imagery, MML). OpenStreetMap and OpenTopoMap tiles are only cached as you view them, as their usage policies forbid bulk downloads. The offline vector map needs no downloading.')));
    poll();
  }

  out.push(
    h('h3', {}, 'Keyboard'),
    h('table', { class: 'ref' }, [['A', 'Add-waypoint mode'], ['S', 'Build-sequence mode'], ['Esc', 'Back to pan mode'], ['Del', 'Delete selected waypoints'], ['L', 'Toggle waypoint labels'], ['Ctrl+Z / Ctrl+Shift+Z', 'Undo / redo'], ['Shift/Ctrl+click', 'Multi-select markers'], ['Double-click marker', 'Edit waypoint'], ['Drag marker', 'Move waypoint']].map(([k, d]) => h('tr', {}, h('td', {}, k), h('td', {}, d)))),
    h('h3', {}, 'Data'),
    h('div', { class: 'hint' }, `Server ${status.version || '?'}${status.offline ? ' (offline mode)' : ''}. Projects: data/projects/*.json (with 3 rolling backups each). Settings: data/settings.json.`));
  return out;
}

boot().catch((err) => { console.error(err); toast(`Startup failed: ${err.message}`, true); });

// for debugging in the console
window.wpp = { store, ui, get settings() { return settings; }, get map() { return mapView; } };
