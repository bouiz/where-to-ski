#!/usr/bin/env python3
"""Fetch open lifts / pistes from LiftRadar (https://liftradar.eu/api) for the
areas listed under "liftradar" in data/resorts.json and write data/lifts.json.

LiftRadar: free JSON, no key, CC BY 4.0, credit "LiftRadar (liftradar.eu)".
It asks clients to read each file at most once an hour, with the ETag; the
workflow runs this script once an hour and we send If-None-Match.
LiftRadar is unofficial; its Swiss data mostly comes from infosnow.ch
(attribution required), which the app credits per area.

Writes the file only when the data changed (fetch times excluded), so the Action
commits only on change. Stdlib only.
"""
from __future__ import annotations

import json
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RESORTS = ROOT / "data" / "resorts.json"
OUT = ROOT / "data" / "lifts.json"
BASE = "https://liftradar.eu/json/ch/"
UA = "where-to-ski/1.0 (+https://github.com/bouiz/where-to-ski)"
KEEP = ("status", "fetched_at", "status_from", "lifts_updated_at", "lifts", "slopes", "website")


def now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def get(url: str, etag: str | None):
    headers = {"User-Agent": UA, "Accept": "application/json"}
    if etag:
        headers["If-None-Match"] = etag
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=30) as r:
            return r.status, json.load(r), r.headers.get("ETag")
    except urllib.error.HTTPError as e:
        if e.code == 304:
            return 304, None, etag
        raise


def main() -> int:
    resorts = json.loads(RESORTS.read_text())["resorts"]
    ids = sorted({i for r in resorts for i in (r.get("liftradar") or {}).get("ids", [])})
    old = json.loads(OUT.read_text()) if OUT.exists() else {}
    old_areas = old.get("areas", {})

    areas, errors = {}, 0
    for aid in ids:
        url = f"{BASE}{aid}.json"
        prev = old_areas.get(aid) or {}
        try:
            status, data, etag = get(url, prev.get("etag"))
        except Exception as e:  # keep the previous values, mark the error
            print(f"{aid}: {e}", file=sys.stderr)
            errors += 1
            areas[aid] = {**prev, "error": str(e)} if prev else {"name": aid, "url": url, "error": str(e)}
            continue
        if status == 304 and prev:
            areas[aid] = {k: v for k, v in prev.items() if k != "error"}
        else:
            rec = {"name": data.get("name"), "url": url, "etag": etag}
            rec.update({k: data.get(k) for k in KEEP})
            rec["sources"] = [s.get("url") for s in (data.get("source_details") or {}).get("conditions", []) if s.get("url")]
            rec["attribution_required"] = [s.get("url") for s in (data.get("source_details") or {}).get("conditions", []) if s.get("attribution_required")]
            areas[aid] = rec
        time.sleep(0.5)

    if errors == len(ids):
        print("all LiftRadar requests failed; keeping the old file", file=sys.stderr)
        return 1

    new = {
        "source": "https://liftradar.eu/api",
        "credit": "LiftRadar (liftradar.eu), CC BY 4.0",
        "license": "https://creativecommons.org/licenses/by/4.0/",
        "disclaimer": "LiftRadar is not an official source. Reports can be late or wrong.",
        "areas": areas,
    }
    strip = lambda a: {k: {kk: vv for kk, vv in v.items() if kk != "etag"} for k, v in a.items()}
    if strip(old_areas) == strip(areas):
        print("lift data unchanged")
        return 0
    new["checked_at"] = now()
    OUT.write_text(json.dumps(new, ensure_ascii=False, indent=1) + "\n")
    print(f"wrote {OUT.relative_to(ROOT)}: {len(areas)} areas, {errors} errors")
    return 0


if __name__ == "__main__":
    sys.exit(main())
