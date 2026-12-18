#!/usr/bin/env python3
"""Fetch measured snow data from the SLF measurement API for the IMIS stations
listed in data/resorts.json and write data/snow.json.

Runs in a GitHub Action (SLF sends no CORS headers, so the browser can't call it).
Stdlib only. Writes the file only when the measured data changed, so the Action
commits only on change.

Sources (https://measurement-api.slf.ch/openapi.json):
  /public/api/imis/measurements          all IMIS stations, last 24 h, 30-min steps (HS = snow height, cm)
  /public/api/imis/daily-snow?period_in_days=3
                                         daily HS and HN_1D (new snow 24 h, cm) — HN_1D is
                                         *modeled* by the SLF snowpack model, not measured
"""
from __future__ import annotations

import json
import os
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RESORTS = ROOT / "data" / "resorts.json"
OUT = ROOT / "data" / "snow.json"

API = "https://measurement-api.slf.ch/public/api/imis"
URL_MEAS = f"{API}/measurements"
URL_DAILY = f"{API}/daily-snow?period_in_days=3"
URL_STATIONS = f"{API}/stations"
DOCS = "https://measurement-api.slf.ch/"
TERMS = "https://www.slf.ch/en/services-and-products/slf-data-service"
UA = "where-to-ski/1.0 (+https://github.com; GitHub Action fetching IMIS snow data)"


def get(url: str):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)


def utc(s: str | None) -> str | None:
    """Normalise SLF timestamps to ISO-8601 UTC with 'Z'. daily-snow omits the Z
    although the schema documents UTC."""
    if not s:
        return None
    s = s.replace("Z", "+00:00")
    d = datetime.fromisoformat(s)
    if d.tzinfo is None:
        d = d.replace(tzinfo=timezone.utc)
    return d.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def num(v):
    return round(float(v), 1) if isinstance(v, (int, float)) else None


def main() -> int:
    resorts = json.loads(RESORTS.read_text())["resorts"]
    wanted = sorted({s["code"] for r in resorts for s in (r.get("imis") or {}).get("stations", [])})
    if not wanted:
        print("no IMIS stations in resorts.json", file=sys.stderr)
        return 1

    stations = {s["code"]: s for s in get(URL_STATIONS)}
    meas = get(URL_MEAS)
    daily = get(URL_DAILY)

    # latest non-null HS per station from the 30-min series
    latest: dict[str, dict] = {}
    for m in meas:
        code = m.get("station_code")
        if code not in wanted or m.get("HS") is None:
            continue
        t = utc(m.get("measure_date"))
        if code not in latest or t > latest[code]["t"]:
            latest[code] = {"t": t, "hs": m["HS"]}

    # modeled daily new snow per station, newest first
    hn: dict[str, list] = {}
    for d in daily:
        code = d.get("station_code")
        if code in wanted:
            hn.setdefault(code, []).append((utc(d.get("measure_date")), d.get("HN_1D")))
    for v in hn.values():
        v.sort(reverse=True)

    out_st = {}
    for code in wanted:
        meta = stations.get(code, {})
        rec = {
            "label": meta.get("label"),
            "elevation": num(meta.get("elevation")),
            "lat": meta.get("lat"),
            "lon": meta.get("lon"),
            "hs_cm": None,
            "measured_at": None,
            "hn24_cm": None,
            "hn48_cm": None,
            "hn_date": None,
            "hn_note": "new snow is modeled by the SLF snowpack model from IMIS data (HN_1D), not measured directly",
            "source_url": f"{API}/station/{code}/measurements",
            "hn_source_url": URL_DAILY,
        }
        if code in latest:
            rec["hs_cm"] = num(latest[code]["hs"])
            rec["measured_at"] = latest[code]["t"]
        vals = [(t, v) for t, v in hn.get(code, []) if v is not None]
        if vals:
            rec["hn24_cm"] = num(vals[0][1])
            rec["hn_date"] = vals[0][0]
            if len(vals) > 1:
                rec["hn48_cm"] = num(vals[0][1] + vals[1][1])
        if code not in stations:
            rec["error"] = "station not in SLF station list"
        out_st[code] = rec

    new = {
        "source": DOCS,
        "terms": TERMS,
        "endpoints": [URL_MEAS, URL_DAILY, URL_STATIONS],
        "workflow_url": os.environ.get("WORKFLOW_URL"),
        "stations": out_st,
    }

    old = {}
    if OUT.exists():
        try:
            old = json.loads(OUT.read_text())
        except json.JSONDecodeError:
            pass
    if old.get("stations") == new["stations"]:
        print("snow data unchanged")
        return 0

    new["fetched_at"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    OUT.write_text(json.dumps(new, ensure_ascii=False, indent=1) + "\n")
    with_hs = sum(1 for s in out_st.values() if s["hs_cm"] is not None)
    print(f"wrote {OUT.relative_to(ROOT)}: {len(out_st)} stations, {with_hs} with snow height")
    return 0


if __name__ == "__main__":
    sys.exit(main())
