#!/usr/bin/env python3
"""
Offline setup for GPS Sequence Planner. Needs internet once; afterwards
`python3 server.py` works with no network. Python standard library only.

Everyone:
  python3 setup_offline.py                  # = map: download the prebuilt Finland map
  python3 setup_offline.py map              # from the latest GitHub release (split parts,
                                            #   verified with SHA-256 and reassembled)
  python3 setup_offline.py map --url DIR_OR_URL   # from a shared drive / web folder
  python3 setup_offline.py assets           # re-download JS libraries, fonts, icons

Maintainer (makes a fresh map and publishes it):
  python3 setup_offline.py build            # extract Finland from the latest Protomaps build
  python3 setup_offline.py build --maxzoom 13 | --bbox 24.5,60.0,25.5,60.5 --name helsinki
  python3 setup_offline.py publish          # split into <2 GiB parts + manifest, upload as a
                                            #   GitHub release (needs the `gh` CLI)
  python3 setup_offline.py publish --dry-run   # only write the parts to data/release/

The map is an extract of the Protomaps daily OpenStreetMap build
(https://docs.protomaps.com/basemaps/downloads), cut with the `pmtiles` CLI
(https://github.com/protomaps/go-pmtiles).
Map data (c) OpenStreetMap contributors, available under the ODbL.
"""
import argparse
import hashlib
import io
import json
import os
import platform
import shutil
import stat
import subprocess
import sys
import tarfile
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from concurrent.futures import ThreadPoolExecutor

ROOT = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(ROOT, "static")
VENDOR = os.path.join(STATIC, "vendor")
ASSETS = os.path.join(STATIC, "assets")
TOOLS = os.path.join(ROOT, "tools")
MAPS = os.path.join(ROOT, "data", "maps")

UA = "GPS-Sequence-Planner-setup/1.0"
DEFAULT_REPO = "HenriVSL/gps-sequence-planner"
RELEASE_DIR = os.path.join(ROOT, "data", "release")
PART_SIZE_MIB = 1900  # GitHub release assets must be < 2 GiB each
CHUNK = 1 << 20

# Pinned versions known to work together.
MAPLIBRE = "6.22.0"
PMTILES_JS = "4.5.0"
BASEMAPS_JS = "5.7.2"
PMTILES_CLI = "1.31.2"

NPM_FILES = [
    (f"https://unpkg.com/maplibre-gl@{MAPLIBRE}/dist/maplibre-gl.mjs", "maplibre/maplibre-gl.mjs"),
    (f"https://unpkg.com/maplibre-gl@{MAPLIBRE}/dist/maplibre-gl-worker.mjs", "maplibre/maplibre-gl-worker.mjs"),
    (f"https://unpkg.com/maplibre-gl@{MAPLIBRE}/dist/maplibre-gl.css", "maplibre/maplibre-gl.css"),
    (f"https://unpkg.com/maplibre-gl@{MAPLIBRE}/LICENSE.txt", "maplibre/LICENSE.txt"),
    (f"https://unpkg.com/pmtiles@{PMTILES_JS}/dist/pmtiles.js", "pmtiles/pmtiles.js"),
    (f"https://unpkg.com/pmtiles@{PMTILES_JS}/package.json", "pmtiles/package.json"),
    (f"https://unpkg.com/@protomaps/basemaps@{BASEMAPS_JS}/dist/basemaps.js", "basemaps/basemaps.js"),
]

ASSET_BASE = "https://raw.githubusercontent.com/protomaps/basemaps-assets/main"
FONTSTACKS = ["Noto Sans Regular", "Noto Sans Medium", "Noto Sans Italic"]
# Latin, Latin-ext (Sámi), Greek, Cyrillic, general punctuation. Other ranges
# are answered with an empty glyph set by server.py.
GLYPH_RANGES = [0, 256, 512, 768, 1024, 1280, 8192, 8448]
SPRITE_FLAVORS = ["light", "dark", "white", "grayscale", "black"]

BUILDS_JSON = "https://build-metadata.protomaps.dev/builds.json"
BUILD_URL = "https://build.protomaps.com/{key}"


def log(*a):
    print(*a, flush=True)


def fetch(url, timeout=60):
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def save(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".part"
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, path)


def setup_assets(force=False):
    jobs = []
    for url, rel in NPM_FILES:
        jobs.append((url, os.path.join(VENDOR, rel)))
    jobs.append((f"{ASSET_BASE}/fonts/OFL.txt", os.path.join(ASSETS, "fonts", "OFL.txt")))
    for fs in FONTSTACKS:
        for r in GLYPH_RANGES:
            name = f"{r}-{r + 255}.pbf"
            url = f"{ASSET_BASE}/fonts/{urllib.request.quote(fs)}/{name}"
            jobs.append((url, os.path.join(ASSETS, "fonts", fs, name)))
    for fl in SPRITE_FLAVORS:
        for suffix in (".json", ".png", "@2x.json", "@2x.png"):
            url = f"{ASSET_BASE}/sprites/v4/{fl}{suffix}"
            jobs.append((url, os.path.join(ASSETS, "sprites", "v4", fl + suffix)))

    todo = [(u, p) for u, p in jobs if force or not os.path.exists(p)]
    if not todo:
        log("assets: all present")
        return

    def one(job):
        url, path = job
        try:
            save(path, fetch(url))
            return None
        except Exception as e:  # noqa: BLE001
            return f"{url}: {e}"

    log(f"assets: downloading {len(todo)} files ...")
    with ThreadPoolExecutor(8) as ex:
        errors = [e for e in ex.map(one, todo) if e]
    for e in errors:
        log("  FAILED", e)
    if errors:
        sys.exit("assets: some downloads failed, re-run to retry")
    log("assets: done")


def pmtiles_binary():
    exe = "pmtiles.exe" if os.name == "nt" else "pmtiles"
    local = os.path.join(TOOLS, exe)
    if os.path.exists(local):
        return local
    found = shutil.which("pmtiles")
    if found:
        return found
    system = platform.system()
    machine = platform.machine().lower()
    arch = "arm64" if machine in ("arm64", "aarch64") else "x86_64"
    v = PMTILES_CLI
    base = f"https://github.com/protomaps/go-pmtiles/releases/download/v{v}/"
    if system == "Linux":
        name = f"go-pmtiles_{v}_Linux_{arch}.tar.gz"
    elif system == "Darwin":
        name = f"go-pmtiles-{v}_Darwin_{arch}.zip"
    elif system == "Windows":
        name = f"go-pmtiles_{v}_Windows_{arch}.zip"
    else:
        sys.exit(f"Unsupported platform {system}; install pmtiles manually and put it on PATH")
    log(f"map: downloading pmtiles CLI ({name}) ...")
    blob = fetch(base + name, timeout=300)
    os.makedirs(TOOLS, exist_ok=True)
    if name.endswith(".tar.gz"):
        with tarfile.open(fileobj=io.BytesIO(blob)) as t:
            member = next(m for m in t.getmembers() if os.path.basename(m.name) == exe)
            data = t.extractfile(member).read()
    else:
        with zipfile.ZipFile(io.BytesIO(blob)) as z:
            member = next(n for n in z.namelist() if os.path.basename(n) == exe)
            data = z.read(member)
    save(local, data)
    os.chmod(local, os.stat(local).st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return local


def latest_build():
    builds = json.loads(fetch(BUILDS_JSON))
    builds.sort(key=lambda b: b["key"])
    return builds[-1]["key"]


def write_meta(path, meta):
    with open(path + ".json", "w") as f:
        json.dump(meta, f)


def cmd_build(args):
    exe = pmtiles_binary()
    key = args.build or latest_build()
    if not key.endswith(".pmtiles"):
        key += ".pmtiles"
    src = BUILD_URL.format(key=key)
    os.makedirs(MAPS, exist_ok=True)
    out = os.path.join(MAPS, f"{args.name}.pmtiles")
    tmp = out + ".part.pmtiles"
    cmd = [exe, "extract", src, tmp, f"--maxzoom={args.maxzoom}",
           f"--download-threads={args.threads}"]
    if args.bbox:
        cmd.append(f"--bbox={args.bbox}")
    else:
        cmd.append(f"--region={os.path.join(TOOLS, 'finland_region.geojson')}")
    log(f"build: extracting from {src}")
    log("       " + " ".join(cmd))
    log("       (this downloads roughly 1-2 GB for all of Finland at maxzoom 15; be patient)")
    subprocess.run(cmd, check=True)
    os.replace(tmp, out)
    write_meta(out, {"build": key, "maxzoom": args.maxzoom, "bbox": args.bbox or "finland_region"})
    log(f"build: done -> {out} ({os.path.getsize(out) / 1e6:.0f} MB)")


# ------------------------------------------------------------------ split / publish
def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(CHUNK), b""):
            h.update(block)
    return h.hexdigest()


def split_map(name, part_mib):
    src = os.path.join(MAPS, f"{name}.pmtiles")
    if not os.path.isfile(src):
        sys.exit(f"publish: {src} not found. Run `python3 setup_offline.py build` first.")
    meta = {}
    if os.path.exists(src + ".json"):
        with open(src + ".json") as f:
            meta = json.load(f)
    outdir = os.path.join(RELEASE_DIR, name)
    shutil.rmtree(outdir, ignore_errors=True)
    os.makedirs(outdir)
    part_size = part_mib * 1024 * 1024
    total = hashlib.sha256()
    parts = []
    with open(src, "rb") as f:
        idx = 0
        while True:
            idx += 1
            fname = f"{name}.pmtiles.{idx:03d}"
            h = hashlib.sha256()
            written = 0
            with open(os.path.join(outdir, fname), "wb") as out:
                while written < part_size:
                    block = f.read(min(CHUNK, part_size - written))
                    if not block:
                        break
                    out.write(block)
                    h.update(block)
                    total.update(block)
                    written += len(block)
            if written == 0:
                os.remove(os.path.join(outdir, fname))
                break
            parts.append({"file": fname, "size": written, "sha256": h.hexdigest()})
            log(f"publish: {fname} {written / 1e6:.0f} MB")
            if written < part_size:
                break
    manifest = {
        "format": "gps-sequence-planner-map", "version": 1, "name": name,
        "file": f"{name}.pmtiles", "size": os.path.getsize(src), "sha256": total.hexdigest(),
        "build": meta.get("build", ""), "maxzoom": meta.get("maxzoom"), "bbox": meta.get("bbox"),
        "parts": parts,
        "attribution": "Map data (c) OpenStreetMap contributors, ODbL 1.0. Tiles: Protomaps.",
    }
    mpath = os.path.join(outdir, f"{name}.manifest.json")
    with open(mpath, "w") as f:
        json.dump(manifest, f, indent=1)
    return outdir, manifest


def release_notes(name, man):
    parts = "\n".join(f"         {p['file']}" for p in man["parts"])
    build = (man.get("build") or "").replace(".pmtiles", "")
    when = f"{build[:4]}-{build[4:6]}-{build[6:8]}" if build.isdigit() else "unknown date"
    return f"""Offline vector map **{name}** for [GPS Sequence Planner](https://github.com/{DEFAULT_REPO}):
OpenStreetMap data from {when}, zoom 0-{man.get('maxzoom')}, {man['size'] / 1e6:.0f} MB in {len(man['parts'])} part(s)
(GitHub limits release files to 2 GiB).

## Install with internet

In the app folder run:

```
python3 setup_offline.py
```

It downloads these files, checks them and installs the map. Done.

## Install without internet

1. On a connected computer, download **all** `{name}.pmtiles.NNN` files below and `{name}.manifest.json`.
   Get the app from the repository page (*Code → Download ZIP*).
2. On the offline computer, put the files in the app's **`data/maps/`** folder. Create `data/` and `maps/` if needed:

   ```
   gps-sequence-planner/      <- the app folder (where server.py is)
     server.py
     data/
       maps/
{parts}
         {name}.manifest.json
   ```

   Don't join the parts: the server reads them as one map. Putting them next to `server.py` also works.
3. Start the app: `python3 server.py --offline --open`
   The server should print `offline map: {name} ({man['size'] / 1e6:.0f} MB, read from {len(man['parts'])} parts)`.
   If a part is missing, it tells you which one.

Optional: `python3 setup_offline.py map --url <folder with the files>` verifies the SHA-256 checksums and
joins the parts into one `{name}.pmtiles`. This also works offline.

## Licence

Map data © OpenStreetMap contributors, available under the Open Database License (ODbL 1.0):
https://www.openstreetmap.org/copyright . Keep this attribution on screenshots and prints of the map.
Vector tiles built with Protomaps (https://protomaps.com).
"""


def cmd_publish(args):
    outdir, man = split_map(args.name, args.part_size)
    files = [os.path.join(outdir, f"{args.name}.manifest.json")] + [os.path.join(outdir, p["file"]) for p in man["parts"]]
    build = (man["build"] or "custom").replace(".pmtiles", "")
    tag = f"map-{args.name}-{build}"
    title = f"Offline map: {args.name} (OpenStreetMap {build[:4]}-{build[4:6]}-{build[6:8]})" if build.isdigit() else f"Offline map: {args.name}"
    notes = release_notes(args.name, man)
    if args.dry_run:
        log(f"publish: dry run, parts in {outdir}. To upload:")
        log("  gh release create " + tag + " --repo " + args.repo + " --title '" + title + "' " + " ".join(files))
        return
    if not shutil.which("gh"):
        sys.exit(f"publish: the GitHub CLI `gh` is needed to upload. Parts are ready in {outdir}")
    log(f"publish: uploading release {tag} to {args.repo} ...")
    subprocess.run(["gh", "release", "create", tag, "--repo", args.repo, "--title", title,
                    "--notes", notes, *files], check=True)
    if not args.keep:
        shutil.rmtree(outdir, ignore_errors=True)
    log(f"publish: done -> https://github.com/{args.repo}/releases/tag/{tag}")


# ------------------------------------------------------------------ download
def http_json(url):
    return json.loads(fetch(url))


def find_release(repo, name):
    """Newest release that carries <name>.manifest.json. Returns (tag, {asset_name: url}, private)."""
    want = f"{name}.manifest.json"
    try:
        releases = http_json(f"https://api.github.com/repos/{repo}/releases?per_page=50")
        private = False
    except urllib.error.HTTPError as e:
        if e.code != 404 or not shutil.which("gh"):
            raise
        # private repository: ask the logged-in GitHub CLI
        out = subprocess.run(["gh", "api", f"repos/{repo}/releases?per_page=50"], capture_output=True, text=True)
        if out.returncode:
            raise
        releases, private = json.loads(out.stdout), True
    for rel in releases:
        assets = {a["name"]: a["browser_download_url"] for a in rel.get("assets", [])}
        if want in assets and not rel.get("draft"):
            return rel["tag_name"], assets, private
    return None, None, private


def download_to(url, dest, expected_size):
    """Download with resume (HTTP Range) into dest. expected_size < 0: small file, no resume."""
    if expected_size < 0:
        save(dest, fetch(url))
        return
    have = os.path.getsize(dest) if os.path.exists(dest) else 0
    if have == expected_size:
        return
    if have > expected_size:
        os.remove(dest)
        have = 0
    headers = {"User-Agent": UA}
    if have:
        headers["Range"] = f"bytes={have}-"
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=120) as r:
        if have and r.status != 206:  # server ignored Range: start over
            have = 0
        mode = "ab" if have else "wb"
        done, last = have, 0
        with open(dest, mode) as f:
            for block in iter(lambda: r.read(CHUNK), b""):
                f.write(block)
                done += len(block)
                if done - last > 50 * CHUNK or done == expected_size:
                    last = done
                    print(f"\r       {os.path.basename(dest)}: {done / 1e6:7.0f} / {expected_size / 1e6:.0f} MB", end="", flush=True)
    print()


def cmd_map(args):
    name = args.name
    work = os.path.join(MAPS, f".download-{name}")
    mfile = f"{name}.manifest.json"
    source = args.url
    get = None  # function(asset_name, dest_path, size)

    if source and os.path.isdir(source):  # shared drive / USB stick
        log(f"map: copying from folder {source}")
        def get(asset, dest, size):  # noqa: E306
            shutil.copyfile(os.path.join(source, asset), dest)
    elif source:
        base = source.rstrip("/") + "/"
        log(f"map: downloading from {base}")
        def get(asset, dest, size):  # noqa: E306
            download_to(base + urllib.parse.quote(asset), dest, size)
    else:
        repo = args.repo
        log(f"map: looking for a published map in github.com/{repo} releases ...")
        try:
            tag, assets, private = find_release(repo, name)
        except Exception as e:  # noqa: BLE001
            sys.exit(f"map: could not list releases of {repo}: {e}")
        if not tag:
            sys.exit(f"map: no release with {mfile} in {repo} yet.\n"
                     "     Build the map yourself: python3 setup_offline.py build")
        log(f"map: release {tag}")
        if private:
            def get(asset, dest, size):  # noqa: E306
                if os.path.exists(dest) and os.path.getsize(dest) == size:
                    return
                log(f"       {asset} (via gh) ...")
                subprocess.run(["gh", "release", "download", tag, "--repo", repo, "--pattern", asset,
                                "--dir", os.path.dirname(dest), "--clobber"], check=True)
        else:
            def get(asset, dest, size):  # noqa: E306
                download_to(assets[asset], dest, size)

    os.makedirs(work, exist_ok=True)
    mpath = os.path.join(work, mfile)
    if os.path.exists(mpath):
        os.remove(mpath)
    get(mfile, mpath, -1)
    with open(mpath) as f:
        man = json.load(f)
    if man.get("format") != "gps-sequence-planner-map":
        sys.exit("map: not a GPS Sequence Planner map manifest")
    log(f"map: {man['file']} {man['size'] / 1e6:.0f} MB in {len(man['parts'])} part(s), "
        f"build {man.get('build') or '?'}, zoom 0-{man.get('maxzoom')}")
    out = os.path.join(MAPS, man["file"])
    if os.path.exists(out) and os.path.getsize(out) == man["size"] and sha256_file(out) == man["sha256"]:
        log("map: already installed and up to date")
        shutil.rmtree(work, ignore_errors=True)
        return

    for p in man["parts"]:
        dest = os.path.join(work, p["file"])
        for attempt in (1, 2):
            get(p["file"], dest, p["size"])
            if os.path.getsize(dest) == p["size"] and sha256_file(dest) == p["sha256"]:
                break
            log(f"map: {p['file']} failed verification, downloading again")
            os.remove(dest)
        else:
            sys.exit(f"map: {p['file']} is corrupt; re-run to retry")

    log("map: reassembling ...")
    tmp = os.path.join(work, man["file"] + ".assembling")
    h = hashlib.sha256()
    with open(tmp, "wb") as outf:
        for p in man["parts"]:
            with open(os.path.join(work, p["file"]), "rb") as inf:
                for block in iter(lambda: inf.read(CHUNK), b""):
                    outf.write(block)
                    h.update(block)
    if h.hexdigest() != man["sha256"]:
        sys.exit("map: reassembled file failed SHA-256 check; re-run to retry")
    os.replace(tmp, out)
    write_meta(out, {"build": man.get("build"), "maxzoom": man.get("maxzoom"), "bbox": man.get("bbox"), "sha256": man["sha256"]})
    shutil.rmtree(work, ignore_errors=True)
    log(f"map: installed {out}. Restart server.py if it is running.")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("what", nargs="?", default="map", choices=["map", "assets", "build", "publish"])
    ap.add_argument("--name", default="finland", help="map name in data/maps/ (default finland)")
    ap.add_argument("--repo", default=DEFAULT_REPO, help=f"GitHub repo for releases (default {DEFAULT_REPO})")
    ap.add_argument("--url", help="map: folder path or base URL holding <name>.manifest.json and the parts")
    ap.add_argument("--maxzoom", type=int, default=15, help="build: 0-15, default 15 (full detail)")
    ap.add_argument("--bbox", help="build: min_lon,min_lat,max_lon,max_lat instead of the Finland outline")
    ap.add_argument("--build", help="build: Protomaps build date, e.g. 20261215 (default: latest)")
    ap.add_argument("--threads", type=int, default=4, help="build: download threads")
    ap.add_argument("--part-size", type=int, default=PART_SIZE_MIB, help=f"publish: part size in MiB (default {PART_SIZE_MIB})")
    ap.add_argument("--dry-run", action="store_true", help="publish: only write parts to data/release/")
    ap.add_argument("--keep", action="store_true", help="publish: keep the parts after uploading")
    ap.add_argument("--force", action="store_true", help="assets: re-download")
    args = ap.parse_args()
    {"map": cmd_map, "assets": lambda a: setup_assets(a.force), "build": cmd_build, "publish": cmd_publish}[args.what](args)


if __name__ == "__main__":
    main()
