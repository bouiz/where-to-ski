# Where to ski

A static web app that ranks Swiss ski resorts for a chosen day (today to today + 6), for someone leaving from Zurich. It needs no build step: `index.html` + `app.js` + `style.css`, deployed with GitHub Pages.

**Rule:** the app never shows an invented number. When a value is missing it shows "no data". Every number links to its source and shows when it was fetched, measured or checked.

## Data

| What | Where from | When |
|---|---|---|
| Resort facts: location, altitudes, piste km, lifts, links, day pass, travel times, IMIS stations | `data/resorts.json`, one source URL per field | read from the cited pages on 2026-12-18, date per field |
| Forecast: weather code, max/min temp, snowfall, sunshine, max gusts, snow depth | [Open-Meteo](https://open-meteo.com/en/docs/meteoswiss-api), `meteoswiss_icon_ch2` with per-value fallback to `icon_seamless` (ICON-CH2 covers only 5 days). One multi-location request | live, from the browser |
| Measured snow height (HS), new snow 24 h / 48 h | [SLF measurement API](https://measurement-api.slf.ch/), IMIS stations, written to `data/snow.json` by `scripts/fetch_snow.py` | GitHub Action every 30 min, commits only on change |
| Open lifts / pistes | [LiftRadar](https://liftradar.eu/api) (CC BY 4.0, unofficial; Swiss data mostly from infosnow.ch), per-area files written to `data/lifts.json` by `scripts/fetch_lifts.py`; summed for resorts made of several areas. Not covered: Stoos, Braunwald ("check resort") | same Action, once an hour with ETag, as LiftRadar asks |

Notes:
- SLF's API sends no CORS headers, so the browser never calls it; the Action does.
- SLF's 24 h new snow (`HN_1D`) is *modeled* by SLF's snowpack model from IMIS data, not measured. The app labels it that way. 48 h = sum of the last two daily values.
- Travel times: car = OSRM route from Zürich HB (free-flow, no traffic); train = shortest of the connections from Zürich HB on a weekday morning (transport.opendata.ch). Exact query URLs are in `resorts.json`.
- Day pass: adult 1-day, base or lowest "from" price where the resort uses dynamic pricing. See `note` per resort.

## Ranking

Each factor is scaled to 0–100 and weighted: snow depth 20, fresh snow 15, sunshine 20, wind 10, temperature 5, travel time 20, day pass 5, piste km 5. Missing factors are left out (the weights of the rest are renormalised) and the score shows how many factors it used. Without any forecast, a resort gets no score.

## Workflows

- `.github/workflows/fetch-snow.yml`: cron `*/30` (SLF every run, LiftRadar on the :00 run), manual trigger, and on changes to the scripts.
- `.github/workflows/pages.yml`: deploys the site on push and after each snow update, then runs `tests/smoke.mjs` (Playwright) against the live URL to check that the forecast request from the browser works.

## Local

```sh
python3 -m http.server 8000
python3 scripts/fetch_snow.py      # refresh data/snow.json
python3 scripts/fetch_lifts.py     # refresh data/lifts.json
node tests/smoke.mjs http://localhost:8000/
```
