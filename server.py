#!/usr/bin/env python3
"""
GPS Sequence Planner - local server (Python standard library only).

  python3 server.py                 # http://127.0.0.1:8787
  python3 server.py --port 9000
  python3 server.py --offline       # never touch the network (cached tiles only)
  python3 server.py --open          # ... and open it in the browser
  python3 server.py --host 0.0.0.0  # expose on LAN (no auth! trusted networks only)

Serves:
  /                      the web app (static/)
  /maps/<name>.pmtiles   offline vector maps from data/maps/ (HTTP Range)
  /tiles/<layer>/z/x/y   optional online raster layers, cached in data/tilecache/
  /api/...               projects, settings, status, tile prefetch
"""
import argparse
import json
import math
import mimetypes
import os
import re
import shutil
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(ROOT, "static")
DATA = os.path.join(ROOT, "data")
MAPS = os.path.join(DATA, "maps")
PROJECTS = os.path.join(DATA, "projects")
TILECACHE = os.path.join(DATA, "tilecache")
SETTINGS_FILE = os.path.join(DATA, "settings.json")
CONFIG_FILE = os.path.join(DATA, "config.json")

VERSION = "1.0.0"
UA = "GPS-Sequence-Planner/1.0 (personal offline route planner)"
MAX_BODY = 50 * 1024 * 1024
PREFETCH_CAP = 5000

mimetypes.add_type("text/javascript", ".mjs")
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("application/x-protobuf", ".pbf")
mimetypes.add_type("application/octet-stream", ".pmtiles")
mimetypes.add_type("application/geo+json", ".geojson")

# Online raster layers. Each is optional; cached tiles keep working offline.
# prefetch: whether area pre-download is allowed (OSM / OpenTopoMap tile
# policies forbid bulk downloading, so only passive caching is done for them).
LAYERS = {
    "opentopomap": {
        "name": "OpenTopoMap (online)",
        "url": "https://tile.opentopomap.org/{z}/{x}/{y}.png",
        "maxzoom": 17,
        "attribution": "© OpenStreetMap contributors, SRTM | © OpenTopoMap (CC-BY-SA)",
        "prefetch": False,
    },
    "osm": {
        "name": "OpenStreetMap raster (online)",
        "url": "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
        "maxzoom": 19,
        "attribution": "© OpenStreetMap contributors",
        "prefetch": False,
    },
    "esri_imagery": {
        "name": "Satellite – Esri World Imagery (online)",
        "url": "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
        "maxzoom": 19,
        "attribution": "Imagery © Esri, Maxar, Earthstar Geographics, and the GIS User Community",
        "prefetch": True,
    },
    "mml_maastokartta": {
        "name": "MML Maastokartta – topographic (online, API key)",
        "url": "https://avoin-karttakuva.maanmittauslaitos.fi/avoin/wmts/1.0.0/maastokartta/default/WGS84_Pseudo-Mercator/{z}/{y}/{x}.png?api-key={key}",
        "maxzoom": 16,
        "attribution": "© Maanmittauslaitos (CC BY 4.0)",
        "prefetch": True,
        "needs_key": True,
    },
    "mml_taustakartta": {
        "name": "MML Taustakartta – background (online, API key)",
        "url": "https://avoin-karttakuva.maanmittauslaitos.fi/avoin/wmts/1.0.0/taustakartta/default/WGS84_Pseudo-Mercator/{z}/{y}/{x}.png?api-key={key}",
        "maxzoom": 16,
        "attribution": "© Maanmittauslaitos (CC BY 4.0)",
        "prefetch": True,
        "needs_key": True,
    },
    "mml_ortokuva": {
        "name": "MML Ortokuva – aerial imagery (online, API key)",
        "url": "https://avoin-karttakuva.maanmittauslaitos.fi/avoin/wmts/1.0.0/ortokuva/default/WGS84_Pseudo-Mercator/{z}/{y}/{x}.jpg?api-key={key}",
        "maxzoom": 18,
        "attribution": "© Maanmittauslaitos (CC BY 4.0)",
        "prefetch": True,
        "needs_key": True,
    },
}

EMPTY_PBF = b""  # an empty protobuf = glyph range with no glyphs
NAME_RE = re.compile(r"^[A-Za-z0-9 _.\-äöåÄÖÅ()]{1,80}$")

OFFLINE = False
_lock = threading.Lock()
_prefetch = {"running": False, "layer": None, "total": 0, "done": 0, "failed": 0, "cached": 0, "cancel": False}


# ----------------------------------------------------------------- helpers
def read_json(path, default):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return default
    except (OSError, ValueError):
        return default


def write_json_atomic(path, obj, backups=0):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if backups and os.path.exists(path):
        for i in range(backups, 1, -1):
            older, newer = f"{path}.bak{i}", f"{path}.bak{i - 1}"
            if os.path.exists(newer):
                os.replace(newer, older)
        shutil.copy2(path, f"{path}.bak1")
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


def config():
    cfg = read_json(CONFIG_FILE, {})
    if os.environ.get("MML_API_KEY"):
        cfg["mml_api_key"] = os.environ["MML_API_KEY"]
    return cfg


PART_RE = re.compile(r"^(.+\.pmtiles)\.(\d{3})$")


def pmtiles_expected_size(path):
    """Total archive size according to a PMTiles v3 header (None if not PMTiles v3)."""
    try:
        with open(path, "rb") as f:
            h = f.read(127)
    except OSError:
        return None
    if len(h) < 127 or h[:7] != b"PMTiles" or h[7] != 3:
        return None
    v = [int.from_bytes(h[i:i + 8], "little") for i in range(8, 72, 8)]
    # (offset, length) pairs: root dir, metadata, leaf dirs, tile data
    return max(v[i] + v[i + 1] for i in range(0, 8, 2))


_maps_cache = {"key": None, "at": 0.0, "value": ({}, [])}


def map_sources():
    """Cached for a few seconds (called for every map range request)."""
    key = []
    for folder in (MAPS, ROOT):
        try:
            key.append(os.stat(folder).st_mtime_ns)
        except OSError:
            key.append(None)
    now = time.monotonic()
    if _maps_cache["key"] != key or now - _maps_cache["at"] > 5:
        _maps_cache.update(key=key, at=now, value=_scan_maps())
    return _maps_cache["value"]


def _scan_maps():
    """{'finland.pmtiles': [(path, size), ...]} for every usable map in data/maps/.

    A map is either one .pmtiles file, or release parts name.pmtiles.001, .002, ... which
    are served as one file without joining them. Returns (maps, problems).
    """
    maps, problems, parts = {}, [], {}
    # data/maps/ is the home for maps; files dropped next to server.py are found too.
    for folder in (MAPS, ROOT):
        if not os.path.isdir(folder):
            continue
        for fn in sorted(os.listdir(folder)):
            p = os.path.join(folder, fn)
            if not os.path.isfile(p):
                continue
            if fn.endswith(".pmtiles") and ".part" not in fn and fn not in maps:
                maps[fn] = [(p, os.path.getsize(p))]
            m = PART_RE.match(fn)
            if m:
                parts.setdefault(m.group(1), {}).setdefault(int(m.group(2)), p)
    for base, nums in parts.items():
        if base in maps:
            continue  # a joined file wins
        idx = sorted(nums)
        if idx != list(range(1, len(idx) + 1)):
            missing = sorted(set(range(1, max(idx) + 1)) - set(idx))
            problems.append(f"{base}: missing part(s) " + ", ".join(f"{base}.{i:03d}" for i in missing))
            continue
        maps[base] = [(nums[i], os.path.getsize(nums[i])) for i in idx]
    for name, segs in list(maps.items()):
        have = sum(size for _, size in segs)
        want = pmtiles_expected_size(segs[0][0])
        if want is None:
            problems.append(f"{name}: not a PMTiles v3 file")
            del maps[name]
        elif have < want:
            hint = " (download every finland.pmtiles.NNN part of the release)" if len(segs) > 1 or PART_RE.match(os.path.basename(segs[0][0])) else " (download incomplete?)"
            problems.append(f"{name}: incomplete, {have / 1e6:.0f} of {want / 1e6:.0f} MB{hint}")
            del maps[name]
    return maps, problems


def list_maps():
    maps, _ = map_sources()
    out = []
    for fn, segs in sorted(maps.items()):
        base = fn[: -len(".pmtiles")]
        folder = os.path.dirname(segs[0][0])
        meta = read_json(os.path.join(folder, fn + ".json"), None) or read_json(os.path.join(folder, base + ".manifest.json"), {})
        out.append({
            "name": base,
            "url": f"/maps/{urllib.parse.quote(fn)}",
            "size": sum(size for _, size in segs),
            "parts": len(segs),
            "meta": {k: meta.get(k) for k in ("build", "maxzoom", "bbox") if k in meta},
        })
    return out


def tile_path(layer, z, x, y):
    return os.path.join(TILECACHE, layer, str(z), str(x), str(y))


def sniff_image(data):
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return "application/octet-stream"


def fetch_tile(layer, z, x, y):
    """Return tile bytes from cache or network (and cache it). None if unavailable."""
    path = tile_path(layer, z, x, y)
    if os.path.exists(path):
        with open(path, "rb") as f:
            return f.read()
    if OFFLINE:
        return None
    spec = LAYERS[layer]
    key = config().get("mml_api_key", "")
    if spec.get("needs_key") and not key:
        return None
    url = spec["url"].format(z=z, x=x, y=y, key=urllib.parse.quote(key))
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            data = r.read()
    except (urllib.error.URLError, OSError, ValueError):
        return None
    if sniff_image(data) == "application/octet-stream":
        return None
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.{threading.get_ident()}.tmp"
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, path)
    return data


def lonlat_to_tile(lon, lat, z):
    lat = max(min(lat, 85.0511), -85.0511)
    n = 2 ** z
    x = int((lon + 180.0) / 360.0 * n)
    y = int((1.0 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2.0 * n)
    return min(max(x, 0), n - 1), min(max(y, 0), n - 1)


def tiles_in_bbox(bbox, zmin, zmax):
    w, s, e, n = bbox
    for z in range(zmin, zmax + 1):
        x0, y0 = lonlat_to_tile(w, n, z)
        x1, y1 = lonlat_to_tile(e, s, z)
        for x in range(x0, x1 + 1):
            for y in range(y0, y1 + 1):
                yield z, x, y


def count_tiles(bbox, zmin, zmax):
    w, s, e, n = bbox
    total = 0
    for z in range(zmin, zmax + 1):
        x0, y0 = lonlat_to_tile(w, n, z)
        x1, y1 = lonlat_to_tile(e, s, z)
        total += (x1 - x0 + 1) * (y1 - y0 + 1)
    return total


def run_prefetch(layer, bbox, zmin, zmax):
    tiles = list(tiles_in_bbox(bbox, zmin, zmax))
    with _lock:
        _prefetch.update(running=True, layer=layer, total=len(tiles), done=0, failed=0, cached=0, cancel=False)

    def one(t):
        if _prefetch["cancel"]:
            return
        z, x, y = t
        already = os.path.exists(tile_path(layer, z, x, y))
        ok = fetch_tile(layer, z, x, y) is not None
        with _lock:
            _prefetch["done"] += 1
            if already:
                _prefetch["cached"] += 1
            elif not ok:
                _prefetch["failed"] += 1
        if not already:
            time.sleep(0.05)  # be polite

    try:
        with ThreadPoolExecutor(2) as ex:
            list(ex.map(one, tiles))
    finally:
        with _lock:
            _prefetch["running"] = False


# ----------------------------------------------------------------- handler
class Handler(SimpleHTTPRequestHandler):
    server_version = "GPS-Sequence-Planner/" + VERSION

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=STATIC, **kw)

    def log_message(self, fmt, *args):
        if getattr(self.server, "verbose", False):
            super().log_message(fmt, *args)

    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    # -- responses
    def send_json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def send_bytes(self, data, ctype, status=200, cache="no-cache"):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", cache)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def error_json(self, status, msg):
        self.send_json({"error": msg}, status)

    def read_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > MAX_BODY:
            raise ValueError("body too large")
        raw = self.rfile.read(n) if n else b""
        return json.loads(raw.decode("utf-8")) if raw else None

    # -- routing
    def route(self, method):
        path = urllib.parse.unquote(urllib.parse.urlsplit(self.path).path)
        try:
            if path.startswith("/api/"):
                return self.api(method, path[5:])
            if method in ("GET", "HEAD"):
                if path.startswith("/maps/"):
                    return self.serve_map(path[6:])
                if path.startswith("/tiles/"):
                    return self.serve_tile(path[7:])
                if path.startswith("/assets/fonts/") and path.endswith(".pbf"):
                    return self.serve_glyphs(path)
                if path.startswith("/data/") or ".." in path:
                    return self.error_json(404, "not found")
                return super().do_GET() if method == "GET" else super().do_HEAD()
            return self.error_json(405, "method not allowed")
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:  # noqa: BLE001
            try:
                self.error_json(500, f"{type(e).__name__}: {e}")
            except Exception:  # noqa: BLE001
                pass

    def do_GET(self):
        self.route("GET")

    def do_HEAD(self):
        self.route("HEAD")

    def do_PUT(self):
        self.route("PUT")

    def do_POST(self):
        self.route("POST")

    def do_DELETE(self):
        self.route("DELETE")

    # -- static extras
    def serve_glyphs(self, path):
        rel = path[len("/assets/"):]
        full = os.path.normpath(os.path.join(STATIC, "assets", rel))
        if full.startswith(os.path.join(STATIC, "assets")) and os.path.isfile(full):
            with open(full, "rb") as f:
                return self.send_bytes(f.read(), "application/x-protobuf", cache="max-age=86400")
        return self.send_bytes(EMPTY_PBF, "application/x-protobuf", cache="max-age=86400")

    def serve_map(self, name):
        if "/" in name or "\\" in name or not name.endswith(".pmtiles"):
            return self.error_json(404, "not found")
        segs = map_sources()[0].get(name)
        if not segs:
            return self.error_json(404, "map not found")
        size = sum(n for _, n in segs)
        rng = self.headers.get("Range")
        start, end = 0, size - 1
        status = 200
        if rng:
            m = re.match(r"bytes=(\d*)-(\d*)$", rng.strip())
            if not m or m.groups() == ("", ""):
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.end_headers()
                return
            a, b = m.groups()
            if a == "":
                start, end = max(0, size - int(b)), size - 1
            else:
                start = int(a)
                end = min(int(b), size - 1) if b else size - 1
            if start > end or start >= size:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.end_headers()
                return
            status = 206
        length = end - start + 1
        self.send_response(status)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(length))
        self.send_header("Cache-Control", "no-cache")
        stamp = "-".join(f"{int(os.path.getmtime(p))}.{n}" for p, n in segs)
        self.send_header("ETag", f'"{stamp}"')
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        if self.command == "HEAD":
            return
        # Stream [start, end] across the parts as if they were one file.
        pos, remaining = start, length
        seg_start = 0
        for path, n in segs:
            seg_end = seg_start + n
            if remaining > 0 and pos < seg_end:
                with open(path, "rb") as f:
                    f.seek(pos - seg_start)
                    take = min(remaining, seg_end - pos)
                    while take > 0:
                        chunk = f.read(min(1 << 20, take))
                        if not chunk:
                            return
                        self.wfile.write(chunk)
                        take -= len(chunk)
                        pos += len(chunk)
                        remaining -= len(chunk)
            seg_start = seg_end

    def serve_tile(self, rest):
        m = re.match(r"^([a-z0-9_]+)/(\d+)/(\d+)/(\d+)(?:\.\w+)?$", rest)
        if not m or m.group(1) not in LAYERS:
            return self.error_json(404, "unknown tile")
        layer = m.group(1)
        z, x, y = (int(v) for v in m.groups()[1:])
        if z > 22 or x >= 2 ** z or y >= 2 ** z:
            return self.error_json(404, "out of range")
        data = fetch_tile(layer, z, x, y)
        if data is None:
            return self.send_bytes(b"", "text/plain", status=404, cache="no-store")
        return self.send_bytes(data, sniff_image(data), cache="max-age=3600")

    # -- API
    def api(self, method, path):
        parts = [p for p in path.split("/") if p]
        if not parts:
            return self.error_json(404, "not found")
        head = parts[0]

        if head == "status" and method == "GET":
            cfg = config()
            layers = []
            for lid, spec in LAYERS.items():
                cache_dir = os.path.join(TILECACHE, lid)
                layers.append({
                    "id": lid, "name": spec["name"], "maxzoom": spec["maxzoom"],
                    "attribution": spec["attribution"], "prefetch": spec["prefetch"],
                    "available": (not spec.get("needs_key")) or bool(cfg.get("mml_api_key")),
                    "has_cache": os.path.isdir(cache_dir),
                })
            return self.send_json({
                "version": VERSION, "offline": OFFLINE, "maps": list_maps(), "map_problems": map_sources()[1],
                "maps_dir": MAPS, "layers": layers,
                "mml_key_set": bool(cfg.get("mml_api_key")), "prefetch_cap": PREFETCH_CAP,
            })

        if head == "config":
            if method == "GET":
                cfg = config()
                return self.send_json({"mml_api_key_set": bool(cfg.get("mml_api_key"))})
            if method == "PUT":
                body = self.read_body() or {}
                cfg = read_json(CONFIG_FILE, {})
                if "mml_api_key" in body:
                    key = str(body["mml_api_key"]).strip()
                    if key and not re.match(r"^[A-Za-z0-9\-_]{8,100}$", key):
                        return self.error_json(400, "invalid API key format")
                    cfg["mml_api_key"] = key
                write_json_atomic(CONFIG_FILE, cfg)
                return self.send_json({"ok": True})

        if head == "settings":
            if method == "GET":
                return self.send_json(read_json(SETTINGS_FILE, {}))
            if method == "PUT":
                body = self.read_body()
                if not isinstance(body, dict):
                    return self.error_json(400, "expected object")
                write_json_atomic(SETTINGS_FILE, body)
                return self.send_json({"ok": True})

        if head == "projects":
            os.makedirs(PROJECTS, exist_ok=True)
            if len(parts) == 1 and method == "GET":
                items = []
                for fn in sorted(os.listdir(PROJECTS)):
                    if fn.endswith(".json"):
                        p = os.path.join(PROJECTS, fn)
                        items.append({"name": fn[:-5], "modified": os.path.getmtime(p), "size": os.path.getsize(p)})
                return self.send_json(items)
            if len(parts) == 2:
                name = parts[1]
                if not NAME_RE.match(name) or name.startswith("."):
                    return self.error_json(400, "invalid project name")
                p = os.path.join(PROJECTS, name + ".json")
                if method == "GET":
                    if not os.path.exists(p):
                        return self.error_json(404, "no such project")
                    return self.send_json(read_json(p, {}))
                if method in ("PUT", "POST"):  # POST: navigator.sendBeacon on page close
                    body = self.read_body()
                    if not isinstance(body, dict) or "waypoints" not in body:
                        return self.error_json(400, "not a project")
                    write_json_atomic(p, body, backups=3)
                    return self.send_json({"ok": True, "saved": time.time()})
                if method == "DELETE":
                    if os.path.exists(p):
                        os.replace(p, p + ".deleted")
                    return self.send_json({"ok": True})
            if len(parts) == 3 and parts[2] == "rename" and method == "POST":
                src, body = parts[1], self.read_body() or {}
                dst = str(body.get("to", ""))
                if not (NAME_RE.match(src) and NAME_RE.match(dst)) or dst.startswith("."):
                    return self.error_json(400, "invalid project name")
                ps, pd = os.path.join(PROJECTS, src + ".json"), os.path.join(PROJECTS, dst + ".json")
                if not os.path.exists(ps):
                    return self.error_json(404, "no such project")
                if os.path.exists(pd):
                    return self.error_json(409, "a project with that name exists")
                os.replace(ps, pd)
                return self.send_json({"ok": True})

        if head == "prefetch":
            if method == "GET":
                with _lock:
                    return self.send_json(dict(_prefetch))
            if method == "DELETE":
                _prefetch["cancel"] = True
                return self.send_json({"ok": True})
            if method == "POST":
                body = self.read_body() or {}
                layer = body.get("layer")
                if layer not in LAYERS or not LAYERS[layer]["prefetch"]:
                    return self.error_json(400, "prefetch not allowed for this layer")
                if OFFLINE:
                    return self.error_json(400, "server is in offline mode")
                try:
                    bbox = [float(v) for v in body["bbox"]]
                    zmin, zmax = int(body["minzoom"]), int(body["maxzoom"])
                except (KeyError, TypeError, ValueError):
                    return self.error_json(400, "need bbox [w,s,e,n], minzoom, maxzoom")
                zmax = min(zmax, LAYERS[layer]["maxzoom"])
                if not (0 <= zmin <= zmax):
                    return self.error_json(400, "bad zoom range")
                n = count_tiles(bbox, zmin, zmax)
                if body.get("dry_run"):
                    return self.send_json({"tiles": n, "cap": PREFETCH_CAP})
                if n > PREFETCH_CAP:
                    return self.error_json(400, f"{n} tiles exceeds the cap of {PREFETCH_CAP}; zoom in or lower max zoom")
                if _prefetch["running"]:
                    return self.error_json(409, "a prefetch is already running")
                threading.Thread(target=run_prefetch, args=(layer, bbox, zmin, zmax), daemon=True).start()
                return self.send_json({"ok": True, "tiles": n})

        return self.error_json(404, "unknown API endpoint")


def main():
    global OFFLINE
    ap = argparse.ArgumentParser(description="GPS Sequence Planner local server")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8787)
    ap.add_argument("--offline", action="store_true", help="never fetch from the network")
    ap.add_argument("--verbose", action="store_true", help="log every request")
    ap.add_argument("--open", action="store_true", help="open the app in the default web browser")
    args = ap.parse_args()
    OFFLINE = args.offline
    for d in (MAPS, PROJECTS, TILECACHE):
        os.makedirs(d, exist_ok=True)
    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    srv.daemon_threads = True
    srv.verbose = args.verbose
    maps = list_maps()
    print(f"GPS Sequence Planner {VERSION}  ->  http://{args.host}:{args.port}/")
    for m in maps:
        parts = f", read from {m['parts']} parts" if m["parts"] > 1 else ""
        where = os.path.dirname(map_sources()[0][m["name"] + ".pmtiles"][0][0])
        print(f"  offline map: {m['name']} ({m['size'] / 1e6:.0f} MB{parts}) in {where}")
    for problem in map_sources()[1]:
        print(f"  WARNING: {problem}")
    if not maps:
        print(f"  NOTE: no offline map in {MAPS}")
        print("        Put the release files (finland.pmtiles.001, .002, ...) there, or run:")
        print("        python3 setup_offline.py map")
    if OFFLINE:
        print("  offline mode: online layers serve cached tiles only")
    if args.open:
        import webbrowser
        host = "127.0.0.1" if args.host in ("0.0.0.0", "") else args.host
        threading.Timer(0.5, webbrowser.open, args=(f"http://{host}:{args.port}/",)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")
    sys.exit(0)


if __name__ == "__main__":
    main()
