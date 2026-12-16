// Project state, undo/redo, persistence (server with localStorage fallback).

export const SEQ_COLORS = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#42d4f4', '#f032e6', '#9a6324', '#000075', '#808000'];

export function uid() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

export function emptyProject(name = 'default') {
  return { format: 'waypoint-planner', version: 1, name, nextNum: 1, waypoints: [], sequences: [], view: null, exportSettings: {} };
}

export function normalizeProject(p, name) {
  const out = { ...emptyProject(name), ...p };
  out.waypoints = (p.waypoints || []).filter((w) => Number.isFinite(+w.lat) && Number.isFinite(+w.lon)).map((w) => ({
    id: w.id || uid(), num: Number.isFinite(+w.num) ? +w.num : 0, name: String(w.name ?? ''), desc: String(w.desc ?? ''),
    sym: String(w.sym ?? 'Flag, Blue'), lat: +w.lat, lon: +w.lon,
  }));
  const ids = new Set(out.waypoints.map((w) => w.id));
  out.sequences = (p.sequences || []).map((s, i) => ({
    id: s.id || uid(), name: String(s.name ?? `Sequence ${i + 1}`), color: s.color || SEQ_COLORS[i % SEQ_COLORS.length],
    items: (s.items || []).filter((id) => ids.has(id)), visible: s.visible !== false,
  }));
  const maxNum = out.waypoints.reduce((m, w) => Math.max(m, w.num), 0);
  out.nextNum = Math.max(+out.nextNum || 1, maxNum + 1);
  out.name = name || out.name;
  return out;
}

// ---------------------------------------------------------------- API
async function req(method, url, body) {
  const r = await fetch(url, {
    method, headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `${r.status} ${r.statusText}`);
  return data;
}
export const api = {
  get: (u) => req('GET', u), put: (u, b) => req('PUT', u, b), post: (u, b) => req('POST', u, b), del: (u) => req('DELETE', u),
};
const enc = encodeURIComponent;

// ---------------------------------------------------------------- Store
export class Store extends EventTarget {
  constructor() {
    super();
    this.project = emptyProject();
    this.undoStack = [];
    this.redoStack = [];
    this.saveTimer = null;
    this.saveState = 'saved'; // saved | pending | saving | error | local
    this.serverOk = true;
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  setSaveState(s, msg) { this.saveState = s; this.emit('savestate', { state: s, msg }); }

  async listProjects() {
    try { return await api.get('/api/projects'); } catch { this.serverOk = false; return []; }
  }

  async open(name) {
    let p = null, local = null;
    try { p = await api.get(`/api/projects/${enc(name)}`); } catch { /* offline or missing */ }
    try { local = JSON.parse(localStorage.getItem(`wpp:project:${name}`) || 'null'); } catch { /* corrupt */ }
    // The browser copy wins if it is newer (e.g. the tab closed before the last save reached the server).
    const useLocal = local && (!p || (local.modified || 0) > (p.modified || 0));
    this.project = normalizeProject(useLocal ? local : (p || emptyProject(name)), name);
    if (useLocal && p) setTimeout(() => this.flush(true), 0);
    this.undoStack = []; this.redoStack = [];
    localStorage.setItem('wpp:lastProject', name);
    this.emit('load');
    this.emit('change', { kind: 'load' });
    return this.project;
  }

  async create(name) {
    const p = emptyProject(name);
    await api.put(`/api/projects/${enc(name)}`, p);
    return this.open(name);
  }

  async rename(to) {
    const from = this.project.name;
    await this.flush();
    await api.post(`/api/projects/${enc(from)}/rename`, { to });
    this.project.name = to;
    localStorage.setItem('wpp:lastProject', to);
    await this.flush(true);
    this.emit('load');
  }

  async remove() {
    await api.del(`/api/projects/${enc(this.project.name)}`);
  }

  /** Apply a mutation. fn(project) mutates in place. */
  mutate(fn, { undo = true, kind = 'edit' } = {}) {
    if (undo && !this.inBatch) {
      this.undoStack.push(JSON.stringify(this.project));
      if (this.undoStack.length > 200) this.undoStack.shift();
      this.redoStack = [];
    }
    const r = fn(this.project);
    this.project.modified = Date.now();
    this.emit('change', { kind });
    this.scheduleSave();
    return r;
  }

  /** Group several mutations into one undo step. */
  batch(fn) {
    if (this.inBatch) return fn();
    this.undoStack.push(JSON.stringify(this.project));
    if (this.undoStack.length > 200) this.undoStack.shift();
    this.redoStack = [];
    this.inBatch = true;
    try { return fn(); } finally { this.inBatch = false; }
  }

  undo() {
    if (!this.undoStack.length) return false;
    this.redoStack.push(JSON.stringify(this.project));
    this.project = JSON.parse(this.undoStack.pop());
    this.project.modified = Date.now();
    this.emit('change', { kind: 'undo' });
    this.scheduleSave();
    return true;
  }

  redo() {
    if (!this.redoStack.length) return false;
    this.undoStack.push(JSON.stringify(this.project));
    this.project = JSON.parse(this.redoStack.pop());
    this.project.modified = Date.now();
    this.emit('change', { kind: 'redo' });
    this.scheduleSave();
    return true;
  }

  /** Best-effort synchronous save when the page is closing. */
  flushOnExit() {
    if (this.saveState === 'saved') return;
    const p = this.project;
    try { localStorage.setItem(`wpp:project:${p.name}`, JSON.stringify(p)); } catch { /* quota */ }
    try { navigator.sendBeacon(`/api/projects/${enc(p.name)}`, new Blob([JSON.stringify(p)], { type: 'application/json' })); } catch { /* n/a */ }
  }

  scheduleSave() {
    this.setSaveState('pending');
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flush(), 600);
  }

  async flush(force = false) {
    clearTimeout(this.saveTimer);
    if (!force && this.saveState === 'saved') return;
    const p = this.project;
    try { localStorage.setItem(`wpp:project:${p.name}`, JSON.stringify(p)); } catch { /* quota */ }
    this.setSaveState('saving');
    try {
      await api.put(`/api/projects/${enc(p.name)}`, p);
      this.serverOk = true;
      this.setSaveState('saved');
    } catch (e) {
      this.serverOk = false;
      this.setSaveState('error', e.message);
    }
  }

  // -------------------------------------------------- helpers
  wp(id) { return this.project.waypoints.find((w) => w.id === id); }
  seq(id) { return this.project.sequences.find((s) => s.id === id); }

  addWaypoint(lat, lon, extra = {}) {
    return this.mutate((p) => {
      const num = extra.num ?? p.nextNum;
      const wp = { id: uid(), num, name: extra.name || `WP${String(num).padStart(3, '0')}`, desc: extra.desc || '', sym: extra.sym || 'Flag, Blue', lat, lon };
      p.waypoints.push(wp);
      p.nextNum = Math.max(p.nextNum, num + 1);
      return wp;
    });
  }

  addWaypointsBulk(list) {
    return this.mutate((p) => {
      const used = new Set(p.waypoints.map((w) => w.num));
      const added = [];
      for (const it of list) {
        let num = it.num;
        if (num === undefined || used.has(num)) { while (used.has(p.nextNum)) p.nextNum++; num = p.nextNum; }
        used.add(num);
        p.nextNum = Math.max(p.nextNum, num + 1);
        const wp = { id: uid(), num, name: it.name || `WP${String(num).padStart(3, '0')}`, desc: it.desc || '', sym: it.sym || 'Flag, Blue', lat: it.lat, lon: it.lon };
        p.waypoints.push(wp);
        added.push(wp);
      }
      return added;
    });
  }

  deleteWaypoints(ids) {
    const set = new Set(ids);
    this.mutate((p) => {
      p.waypoints = p.waypoints.filter((w) => !set.has(w.id));
      for (const s of p.sequences) s.items = s.items.filter((id) => !set.has(id));
    });
  }

  addSequence(name, items = []) {
    return this.mutate((p) => {
      const s = { id: uid(), name: name || `Sequence ${p.sequences.length + 1}`, color: SEQ_COLORS[p.sequences.length % SEQ_COLORS.length], items: [...items], visible: true };
      p.sequences.push(s);
      return s;
    });
  }
}
