/* Where to ski — ranks Swiss ski resorts for a chosen day, from Zurich.
 * Rule: never show an invented number. Missing data renders as "no data".
 * Every number carries {source, url, time}. */
'use strict';

const OM_BASE = 'https://api.open-meteo.com/v1/forecast';
const OM_PRIMARY = 'meteoswiss_icon_ch2';
const OM_FALLBACK = 'icon_seamless';
const OM_DAILY = ['weather_code', 'temperature_2m_max', 'temperature_2m_min', 'snowfall_sum', 'sunshine_duration', 'wind_gusts_10m_max', 'snow_depth_mean'];
const MODEL_LABEL = { meteoswiss_icon_ch2: 'MeteoSwiss ICON-CH2', icon_seamless: 'DWD ICON seamless' };
const TZ = 'Europe/Zurich';

const WEIGHTS = { depth: 20, fresh: 15, sun: 20, wind: 10, temp: 5, travel: 20, price: 5, size: 5 };
const FACTOR_LABEL = { depth: 'Snow depth', fresh: 'Fresh snow', sun: 'Sunshine', wind: 'Wind', temp: 'Temperature', travel: 'Travel time', price: 'Day pass', size: 'Piste km' };

const DEFAULT_FILTERS = {
  mode: 'train', maxTravel: 300, minSun: 0, maxGust: 120, noRain: false, hideClosed: true,
  minDepth: 0, minFresh: 0, maxPrice: 130, minKm: 0, sort: 'score', keepMissing: true,
};

const state = {
  resorts: [], resortsMeta: {}, snow: null, snowError: null, lifts: null, liftsError: null,
  forecast: null, forecastError: null, forecastLoading: true,
  days: [], day: 0, open: null,
  filters: loadFilters(),
};

/* ---------- small helpers ---------- */
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp01 = (x) => Math.max(0, Math.min(1, x));
const ND = '<span class="nd">no data</span>';

function loadFilters() {
  try { return { ...DEFAULT_FILTERS, ...JSON.parse(localStorage.getItem('wts-filters') || '{}') }; }
  catch { return { ...DEFAULT_FILTERS }; }
}
function saveFilters() { localStorage.setItem('wts-filters', JSON.stringify(state.filters)); }

function fmtMin(m) {
  if (!isNum(m)) return null;
  const h = Math.floor(m / 60), mm = Math.round(m % 60);
  return h ? `${h}h${String(mm).padStart(2, '0')}` : `${mm} min`;
}
function fmtTime(iso) {
  if (!iso) return 'unknown time';
  const d = new Date(iso);
  if (isNaN(d)) return esc(iso);
  return d.toLocaleString('en-GB', { timeZone: TZ, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}
function fmtDate(iso) {
  if (!iso) return 'unknown date';
  const d = new Date(iso.length === 10 ? iso + 'T12:00:00' : iso);
  return isNaN(d) ? esc(iso) : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}
function ago(iso) {
  const t = new Date(iso).getTime();
  if (!t) return '';
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}
function hostOf(url) { if (url && url.includes(' ; ')) url = url.split(' ; ')[0]; try { return new URL(url, location.href).hostname.replace(/^www\./, ''); } catch { return 'source'; } }
function srcLink(url, label) {
  if (!url) return '<span class="nd">no source</span>';
  if (url.includes(' ; ')) return url.split(' ; ').map((u) => srcLink(u.trim())).join(' + ');
  return `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(label || hostOf(url))}</a>`;
}

/* A sourced value: {v, unit, src, url, time, timeLabel}. Renders "no data" when v is missing. */
function sv(v, extra) { return { v: isNum(v) ? v : null, ...extra }; }
function show(x, digits = 0) {
  if (!x || x.v === null || x.v === undefined) return ND;
  const n = typeof x.v === 'number' ? x.v.toFixed(digits) : esc(x.v);
  return `${n}${x.unit ? `<small>${esc(x.unit)}</small>` : ''}`;
}
function titleOf(x) {
  if (!x) return '';
  return `${x.src || ''}${x.time ? ' · ' + (x.timeLabel || 'fetched') + ' ' + fmtTime(x.time) : ''}`;
}

/* ---------- weather codes (WMO, as used by Open-Meteo) ---------- */
function wx(code) {
  if (!isNum(code)) return { icon: '·', text: 'no data', rain: false };
  if (code === 0) return { icon: '☀️', text: 'Clear', rain: false };
  if (code <= 2) return { icon: '🌤️', text: 'Partly cloudy', rain: false };
  if (code === 3) return { icon: '☁️', text: 'Overcast', rain: false };
  if (code === 45 || code === 48) return { icon: '🌫️', text: 'Fog', rain: false };
  if (code >= 51 && code <= 57) return { icon: '🌦️', text: 'Drizzle', rain: true };
  if (code >= 61 && code <= 67) return { icon: '🌧️', text: 'Rain', rain: true };
  if (code >= 71 && code <= 77) return { icon: '🌨️', text: 'Snow', rain: false };
  if (code >= 80 && code <= 82) return { icon: '🌧️', text: 'Rain showers', rain: true };
  if (code === 85 || code === 86) return { icon: '🌨️', text: 'Snow showers', rain: false };
  if (code >= 95) return { icon: '⛈️', text: 'Thunderstorm', rain: true };
  return { icon: '·', text: `code ${code}`, rain: false };
}

/* ---------- data loading ---------- */
async function loadJSON(url) {
  const r = await fetch(url, { cache: 'no-cache' });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}

function zurichDates(n) {
  const out = [];
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
  for (let i = 0; i < n; i++) out.push(fmt.format(new Date(Date.now() + i * 86400000)));
  return out;
}

function forecastUrl(models) {
  const lat = state.resorts.map((r) => r.location?.lat ?? 0).join(',');
  const lon = state.resorts.map((r) => r.location?.lon ?? 0).join(',');
  const p = new URLSearchParams({
    latitude: lat, longitude: lon,
    daily: OM_DAILY.join(','),
    models: models.join(','), timezone: TZ, forecast_days: '7', past_days: '1',
  });
  return `${OM_BASE}?${p}`;
}

/* One multi-location request. Ask for both models at once so each value can fall back
 * individually (ICON-CH2 only covers ~5 days); if that request fails, retry with the
 * fallback model only. */
async function fetchForecast() {
  const attempts = [[OM_PRIMARY, OM_FALLBACK], [OM_FALLBACK]];
  let lastErr;
  for (const models of attempts) {
    const url = forecastUrl(models);
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
      let j = await r.json();
      if (!Array.isArray(j)) j = [j];
      return { url, models, fetchedAt: new Date().toISOString(), locations: j };
    } catch (e) { lastErr = e; console.warn('forecast attempt failed', models, e); }
  }
  throw lastErr;
}

function pick(block, varName, idx, models) {
  // returns {v, model} using the first model with a non-null value
  if (!block) return { v: null, model: null };
  for (const m of models) {
    const key = models.length > 1 ? `${varName}_${m}` : varName;
    const arr = block[key];
    if (arr && isNum(arr[idx])) return { v: arr[idx], model: m };
  }
  return { v: null, model: null };
}

/* ---------- per-resort derived data for the selected day ---------- */
function forecastFor(i, date) {
  const F = state.forecast;
  if (!F || !F.locations[i]) return null;
  const L = F.locations[i];
  const d = L.daily;
  const di = d?.time?.indexOf(date) ?? -1;
  if (di < 0) return null;
  const meta = (m) => ({ src: `Open-Meteo · ${MODEL_LABEL[m] || m}`, url: F.url, time: F.fetchedAt, model: m });
  const get = (name) => { const p = pick(d, name, di, F.models); return p.model ? { v: p.v, ...meta(p.model) } : { v: null }; };
  const out = {
    code: get('weather_code'),
    tmax: { ...get('temperature_2m_max'), unit: '°' },
    tmin: { ...get('temperature_2m_min'), unit: '°' },
    snowfall: { ...get('snowfall_sum'), unit: 'cm' },
    gust: { ...get('wind_gusts_10m_max'), unit: 'km/h' },
    gridElevation: isNum(L.elevation) ? L.elevation : null,
  };
  const sun = get('sunshine_duration');
  out.sun = { ...sun, v: isNum(sun.v) ? sun.v / 3600 : null, unit: 'h' };
  // fresh snow: snowfall of the previous day + the chosen day (past_days=1 gives yesterday for "today")
  const prev = di > 0 ? pick(d, 'snowfall_sum', di - 1, F.models) : { v: null };
  out.fresh = (isNum(prev.v) && isNum(out.snowfall.v))
    ? { v: prev.v + out.snowfall.v, unit: 'cm', ...meta(out.snowfall.model), note: 'forecast snowfall, day before + chosen day' }
    : { v: null };
  // modelled daily mean snow depth (metres) at the forecast point
  const sd = pick(d, 'snow_depth_mean', di, F.models);
  out.modelDepth = sd.model ? { v: Math.round(sd.v * 100), unit: 'cm', ...meta(sd.model), note: 'model daily mean snow depth at the forecast point' } : { v: null };
  return out;
}

function measuredFor(r) {
  const S = state.snow;
  const codes = (r.imis?.stations || []).map((s) => s.code);
  const res = { stations: [] };
  if (!S || !S.stations) return res;
  for (const code of codes) {
    const st = S.stations[code];
    if (st) res.stations.push({ code, ...st });
  }
  // the first listed station that has a snow height (stations are listed nearest/most representative first)
  const best = res.stations.find((s) => isNum(s.hs_cm));
  if (best) {
    const base = { src: `SLF IMIS ${best.code}${best.label ? ' ' + best.label : ''}${isNum(best.elevation) ? ' (' + best.elevation + ' m)' : ''}`, url: best.source_url || S.source, time: best.measured_at, timeLabel: 'measured', note: S.fetched_at ? `fetched ${fmtTime(S.fetched_at)}` : '' };
    res.hs = { v: best.hs_cm, unit: 'cm', ...base };
    const hnBase = { ...base, src: base.src + ' · SLF snowpack model', url: best.hn_source_url || base.url, time: best.hn_date, timeLabel: 'day of', note: 'modeled from IMIS data, not measured directly' };
    res.hn24 = { v: isNum(best.hn24_cm) ? best.hn24_cm : null, unit: 'cm', ...hnBase };
    res.hn48 = { v: isNum(best.hn48_cm) ? best.hn48_cm : null, unit: 'cm', ...hnBase };
    res.station = best;
  }
  return res;
}

/* Open lifts / pistes from LiftRadar (data/lifts.json, fetched hourly by the Action).
 * Areas of one resort are summed only when every area has a usable report. */
function liftsFor(r) {
  const ids = r.liftradar?.ids || [];
  const L = state.lifts;
  const out = { covered: ids.length > 0, areas: [], lifts: { v: null }, slopes: { v: null }, slopesKm: { v: null }, status: null };
  if (!ids.length || !L?.areas) return out;
  out.areas = ids.map((id) => ({ id, ...(L.areas[id] || { name: id, error: 'not in lifts.json' }) }));
  const usable = (a) => !a.error && a.status && a.status !== 'no_report' && a.lifts && isNum(a.lifts.total);
  const ok = out.areas.every(usable);
  const times = out.areas.map((a) => a.lifts_updated_at || a.fetched_at).filter(Boolean).sort();
  const meta = {
    src: 'LiftRadar' + (out.areas.some((a) => a.attribution_required?.length) ? ' · data: ' + [...new Set(out.areas.flatMap((a) => a.attribution_required || []))].map(hostOf).join(', ') : ''),
    url: out.areas.length === 1 ? out.areas[0].url : 'https://liftradar.eu/api',
    time: times[0] || null, timeLabel: 'reported',
    note: (out.areas.length > 1 ? `sum of ${out.areas.map((a) => a.name || a.id).join(', ')}; ` : '') + (L.checked_at ? `fetched ${fmtTime(L.checked_at)}; ` : '') + 'unofficial, can be late or wrong',
  };
  if (ok) {
    const sum = (f) => out.areas.reduce((t, a) => t + f(a), 0);
    out.lifts = { v: `${sum((a) => a.lifts.open || 0)} / ${sum((a) => a.lifts.total)}`, open: sum((a) => a.lifts.open || 0), total: sum((a) => a.lifts.total), ...meta };
    if (out.areas.every((a) => a.slopes && isNum(a.slopes.total))) out.slopes = { v: `${sum((a) => a.slopes.open || 0)} / ${sum((a) => a.slopes.total)}`, ...meta };
    if (out.areas.every((a) => a.slopes && isNum(a.slopes.open_km) && isNum(a.slopes.total_km))) out.slopesKm = { v: `${sum((a) => a.slopes.open_km).toFixed(1)} / ${sum((a) => a.slopes.total_km)}`, unit: 'km', ...meta };
    out.status = out.areas.some((a) => a.status === 'open') ? 'open' : 'closed';
  }
  return out;
}

function travelFor(r, mode) {
  const t = mode === 'car' ? r.car : r.train;
  if (!t) return { v: null };
  return { v: isNum(t.min) ? t.min : null, km: isNum(t.km) ? t.km : null, to: t.station || t.to || null, src: t.source_label || hostOf(t.source), url: t.source, time: t.checked || state.resortsMeta.checked, timeLabel: 'checked' };
}

function priceFor(r) {
  const p = r.day_pass;
  if (!p) return { v: null };
  return { v: isNum(p.chf) ? p.chf : null, unit: 'CHF', note: p.note, src: hostOf(p.source), url: p.source, time: p.checked, timeLabel: 'checked' };
}
function staticVal(field, unit) {
  if (!field) return { v: null };
  return { v: isNum(field.value) ? field.value : null, unit, src: hostOf(field.source), url: field.source, time: field.checked || state.resortsMeta.checked, timeLabel: 'checked' };
}

function compute(r, i) {
  const date = state.days[state.day];
  const f = forecastFor(i, date);
  const m = measuredFor(r);
  const lifts = liftsFor(r);
  const travel = travelFor(r, state.filters.mode);
  const price = priceFor(r);
  const km = staticVal(r.pistes_km, 'km');

  // depth: measured snow height (SLF) is preferred; model snow depth only as a labelled fallback
  const depth = m.hs || (f && f.modelDepth.v !== null ? f.modelDepth : { v: null });

  const s = {};
  if (depth.v !== null) s.depth = clamp01(depth.v / 120);
  if (f?.fresh.v !== null && f) s.fresh = clamp01(f.fresh.v / 25);
  if (f?.sun.v !== null && f) s.sun = clamp01(f.sun.v / 7);
  if (f?.gust.v !== null && f) s.wind = 1 - clamp01((f.gust.v - 30) / 60);
  if (f?.tmax.v !== null && f) s.temp = 1 - clamp01((f.tmax.v - 2) / 8);
  if (travel.v !== null) s.travel = 1 - clamp01((travel.v - 60) / 180);
  if (price.v !== null) s.price = 1 - clamp01((price.v - 50) / 60);
  if (km.v !== null) s.size = clamp01(km.v / 150);

  let wsum = 0, acc = 0;
  for (const k of Object.keys(s)) { wsum += WEIGHTS[k]; acc += WEIGHTS[k] * s[k]; }
  const hasWeather = !!f && ['sun', 'wind', 'temp'].some((k) => k in s);
  const score = hasWeather && wsum > 0 ? Math.round((acc / wsum) * 100) : null;

  return { r, i, f, m, lifts, depth, travel, price, km, parts: s, score, used: Object.keys(s).length };
}

/* ---------- filtering & sorting ---------- */
function passes(x) {
  const F = state.filters, keep = F.keepMissing;
  const test = (v, ok) => (v === null || v === undefined ? keep : ok(v));
  if (F.maxTravel < 300 && !test(x.travel.v, (v) => v <= F.maxTravel)) return false;
  if (F.minSun > 0 && !test(x.f?.sun.v ?? null, (v) => v >= F.minSun)) return false;
  if (F.maxGust < 120 && !test(x.f?.gust.v ?? null, (v) => v <= F.maxGust)) return false;
  if (F.hideClosed && state.day === 0 && x.lifts.status === 'closed') return false;
  if (F.noRain && !test(x.f?.code.v ?? null, (v) => !wx(v).rain)) return false;
  if (F.minDepth > 0 && !test(x.m.hs?.v ?? null, (v) => v >= F.minDepth)) return false;
  if (F.minFresh > 0 && !test(x.f?.fresh.v ?? null, (v) => v >= F.minFresh)) return false;
  if (F.maxPrice < 130 && !test(x.price.v, (v) => v <= F.maxPrice)) return false;
  if (F.minKm > 0 && !test(x.km.v, (v) => v >= F.minKm)) return false;
  return true;
}

const SORTS = {
  score: (x) => x.score, travel: (x) => (x.travel.v === null ? null : -x.travel.v),
  depth: (x) => x.depth.v, fresh: (x) => x.f?.fresh.v ?? null, sun: (x) => x.f?.sun.v ?? null,
  price: (x) => (x.price.v === null ? null : -x.price.v),
};
function sortItems(items) {
  const key = SORTS[state.filters.sort] || SORTS.score;
  return items.sort((a, b) => {
    const ka = key(a), kb = key(b);
    if (ka === null && kb === null) return (b.score ?? -1) - (a.score ?? -1);
    if (ka === null) return 1;
    if (kb === null) return -1;
    return kb - ka || (b.score ?? -1) - (a.score ?? -1);
  });
}

function activeFilterCount() {
  const F = state.filters, D = DEFAULT_FILTERS;
  return ['maxTravel', 'minSun', 'maxGust', 'noRain', 'hideClosed', 'minDepth', 'minFresh', 'maxPrice', 'minKm'].filter((k) => F[k] !== D[k]).length;
}

/* ---------- rendering ---------- */
function renderDays() {
  const nav = $('#days');
  nav.innerHTML = state.days.map((d, i) => {
    const dt = new Date(d + 'T12:00:00');
    const top = i === 0 ? 'Today' : i === 1 ? 'Tmrw' : dt.toLocaleDateString('en-GB', { weekday: 'short' });
    const bottom = dt.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
    return `<button type="button" class="day${i === state.day ? ' on' : ''}" data-day="${i}" aria-pressed="${i === state.day}"><b>${top}</b><span>${bottom}</span></button>`;
  }).join('');
}

function travelIcon() { return state.filters.mode === 'car' ? '🚗' : '🚆'; }

function liftBadge(x) {
  const L = x.lifts;
  if (!L.covered) return '';
  if (L.lifts.v === null) return ` · lifts ${ND}`;
  const when = L.lifts.time ? ` (${fmtDate(L.lifts.time).replace(/ \d{4}$/, '')})` : '';
  const t = esc(`${L.lifts.src} · reported ${fmtTime(L.lifts.time)} · ${L.lifts.note}`);
  return L.status === 'closed'
    ? ` · <span class="closed" title="${t}">closed${when}</span>`
    : ` · <span title="${t}">${L.lifts.open}/${L.lifts.total} lifts${when}</span>`;
}

function row(x, rank) {
  const { r, f, m } = x;
  const w = wx(f?.code.v);
  const open = state.open === r.id;
  const sunTxt = f && f.sun.v !== null ? `${f.sun.v.toFixed(0)}<small>h</small>` : ND;
  const freshTxt = f && f.fresh.v !== null ? `${f.fresh.v.toFixed(0)}<small>cm</small>` : ND;
  const tmaxTxt = f && f.tmax.v !== null ? `${f.tmax.v.toFixed(0)}<small>°</small>` : ND;
  return `<li class="item${open ? ' open' : ''}" id="r-${esc(r.id)}" data-id="${esc(r.id)}">
    <button type="button" class="sum" aria-expanded="${open}">
      <span class="rank">${rank}</span>
      <span class="name">${esc(r.name)}<span class="sub">${x.travel.v !== null ? `${travelIcon()} ${fmtMin(x.travel.v)}` : `${travelIcon()} ${ND}`}${x.price.v !== null ? ` · CHF ${x.price.v}` : ` · pass ${ND}`}${liftBadge(x)}</span></span>
      <span class="wx" title="${esc(w.text)}${f?.code.src ? ' · ' + esc(titleOf(f.code)) : ''}">${w.icon}</span>
      <span class="metrics">
        <span title="${esc(f ? titleOf(f.tmax) : 'no data')}">${tmaxTxt}</span>
        <span title="Sunshine · ${esc(f ? titleOf(f.sun) : 'no data')}">☀ ${sunTxt}</span>
        <span title="Snow depth · ${esc(titleOf(x.depth))}">▲ ${x.depth.v !== null ? `${x.depth.v.toFixed(0)}<small>cm</small>` : ND}</span>
        <span title="Fresh snow · ${esc(f ? titleOf(f.fresh) : 'no data')}">❄ ${freshTxt}</span>
      </span>
      <span class="score" title="Score from ${x.used}/8 factors">${x.score === null ? ND : x.score}</span>
    </button>
    ${open ? details(x) : ''}
  </li>`;
}

function trow(label, x, digits = 0, extra = '') {
  const has = x && x.v !== null && x.v !== undefined;
  return `<tr><th>${esc(label)}</th><td class="v">${show(x, digits)}${extra}</td>
    <td class="s">${has ? srcLink(x.url, x.src) : (x && x.url ? srcLink(x.url, x.src) : '—')}${has && x.time ? `<span class="t">${esc(x.timeLabel || 'fetched')} ${(x.timeLabel === 'checked' || x.timeLabel === 'day of') ? fmtDate(x.time) : fmtTime(x.time)}</span>` : ''}${x?.note ? `<span class="t">${esc(x.note)}</span>` : ''}</td></tr>`;
}

function details(x) {
  const { r, f, m } = x;
  const date = state.days[state.day];
  const fNA = { v: null };
  const loc = r.location || {};
  const alt = r.altitude || {};
  const lifts = staticVal(r.lifts, '');
  const base = { v: isNum(alt.base) ? alt.base : null, unit: 'm', src: hostOf(alt.source), url: alt.source, time: alt.checked || state.resortsMeta.checked, timeLabel: 'checked' };
  const top = { ...base, v: isNum(alt.top) ? alt.top : null };
  const train = travelFor(r, 'train'), car = travelFor(r, 'car');
  const carKm = { ...car, v: car.km, unit: 'km' };
  const fcNote = state.forecastError ? `forecast failed: ${state.forecastError}` : (state.forecastLoading ? 'loading…' : '');

  const parts = Object.keys(WEIGHTS).map((k) => {
    const has = k in x.parts;
    return `<li class="${has ? '' : 'miss'}"><span>${FACTOR_LABEL[k]}</span><span>${has ? Math.round(x.parts[k] * 100) : 'no data'}</span><span class="w">×${WEIGHTS[k]}</span></li>`;
  }).join('');

  const stations = (r.imis?.stations || []).map((s) => {
    const got = m.stations.find((t) => t.code === s.code);
    return `<li><b>${esc(s.code)}</b> ${esc(s.label || got?.label || '')}${isNum(s.elevation) ? ` · ${s.elevation} m` : ''}${isNum(s.distance_km) ? ` · ${s.distance_km} km away` : ''}: ${got && isNum(got.hs_cm) ? `HS ${got.hs_cm} cm, modeled new snow 24h ${isNum(got.hn24_cm) ? got.hn24_cm + ' cm' : 'no data'}, 48h ${isNum(got.hn48_cm) ? got.hn48_cm + ' cm' : 'no data'} · measured ${fmtTime(got.measured_at)}` : '<span class="nd">no data</span>'}</li>`;
  }).join('') || '<li><span class="nd">no station assigned</span></li>';

  const cams = (r.webcams || []).map((u, i) => srcLink(u, `Webcam${r.webcams.length > 1 ? ' ' + (i + 1) : ''}`)).join(' · ');

  return `<div class="det">
    <div class="links">
      ${(r.snow_report_url || r.official_site) ? `<a class="btn small" href="${esc(r.snow_report_url || r.official_site)}" target="_blank" rel="noopener">Open pistes &amp; lifts: check resort ↗</a>` : '<span class="nd">no snow report link</span>'}
      ${cams}${r.official_site ? ` · ${srcLink(r.official_site, 'Website')}` : ''}
    </div>

    <h3>Forecast for ${esc(fmtDate(date))} ${fcNote ? `<small class="nd">${esc(fcNote)}</small>` : ''}</h3>
    <table>
      ${trow('Weather', f ? { ...f.code, v: f.code.v === null ? null : wx(f.code.v).text } : fNA)}
      ${trow('Max / min temp', f ? f.tmax : fNA, 0, f && f.tmin.v !== null ? ` / ${f.tmin.v.toFixed(0)}<small>°</small>` : '')}
      ${trow('Sunshine', f ? f.sun : fNA, 1)}
      ${trow('Snowfall that day', f ? f.snowfall : fNA, 1)}
      ${trow('Fresh snow (day before + day)', f ? f.fresh : fNA, 1)}
      ${trow('Max wind gusts', f ? f.gust : fNA)}
      ${trow('Model snow depth', f ? f.modelDepth : fNA)}
    </table>
    ${f && f.gridElevation !== null ? `<p class="hint">Forecast point ${esc(loc.place || '')} (${loc.lat}, ${loc.lon}), model terrain height ${Math.round(f.gridElevation)} m. ${srcLink(loc.source, 'location source')}</p>` : ''}

    <h3>Open lifts &amp; pistes (LiftRadar)</h3>
    ${x.lifts.covered ? `<table>
      ${trow('Lifts open / total', x.lifts.lifts)}
      ${trow('Pistes open / total', x.lifts.slopes)}
      ${trow('Piste km open / total', x.lifts.slopesKm)}
    </table>
    ${x.lifts.areas.length > 1 || x.lifts.lifts.v === null ? `<ul class="stations">${x.lifts.areas.map((a) => `<li><b>${esc(a.name || a.id)}</b>: ${a.error ? `<span class="nd">no data</span> (${esc(a.error)})` : a.status === 'no_report' ? '<span class="nd">no report</span>' : `${esc(a.status)}, lifts ${a.lifts?.open ?? 'no data'}/${a.lifts?.total ?? 'no data'}`} · ${srcLink(a.url, 'LiftRadar')}${a.lifts_updated_at ? ` · reported ${fmtTime(a.lifts_updated_at)}` : ''}</li>`).join('')}</ul>` : ''}
    <p class="hint">Credit: <a href="https://liftradar.eu/" target="_blank" rel="noopener">LiftRadar</a> (CC BY 4.0), unofficial; Swiss reports mostly from <a href="https://infosnow.ch/" target="_blank" rel="noopener">infosnow.ch</a>. Confirm with the resort.</p>`
      : '<p class="hint">Not covered by LiftRadar: check resort.</p>'}

    <h3>Measured snow (SLF IMIS)</h3>
    <table>
      ${trow('Snow depth', m.hs || fNA)}
      ${trow('New snow 24 h (modeled)', m.hn24 || fNA)}
      ${trow('New snow 48 h (modeled)', m.hn48 || fNA)}
    </table>
    <ul class="stations">${stations}</ul>
    ${state.snowError ? `<p class="hint nd">snow.json could not be loaded: ${esc(state.snowError)}</p>` : ''}

    <h3>Resort</h3>
    <table>
      ${trow('Adult day pass', x.price)}
      ${trow('Pistes', x.km)}
      ${trow('Lifts', lifts)}
      ${trow('Base altitude', base)}
      ${trow('Top altitude', top)}
      ${trow(`Train from Zürich HB${train.to ? ' to ' + train.to : ''}`, { ...train, unit: 'min' })}
      ${trow(`Car${car.to ? ' to ' + car.to : ''}`, { ...car, unit: 'min' })}
      ${trow('Car distance', carKm)}
    </table>
    ${r.note ? `<p class="hint">${esc(r.note)}</p>` : ''}

    <h3>Score ${x.score === null ? ND : x.score} <small>from ${x.used} of 8 factors (0–100 each, weighted)</small></h3>
    <ul class="parts">${parts}</ul>
  </div>`;
}

function renderStatus() {
  const el = $('#status');
  const bits = [];
  if (state.forecastLoading) bits.push('<span class="spin"></span> Loading forecast…');
  else if (state.forecastError) bits.push(`<span class="warn">Forecast unavailable (${esc(state.forecastError)}). Weather shows “no data”.</span> <button class="link" id="retry">Retry</button>`);
  else if (state.forecast) {
    const ms = state.forecast.models.map((m) => MODEL_LABEL[m] || m).join(' → ');
    bits.push(`Forecast: <a href="${esc(state.forecast.url)}" target="_blank" rel="noopener">Open-Meteo</a> (${esc(ms)}), fetched ${esc(fmtTime(state.forecast.fetchedAt))}`);
  }
  if (state.snow?.fetched_at) bits.push(`Snow: SLF, updated ${esc(ago(state.snow.fetched_at))}`);
  else if (state.snowError) bits.push('<span class="warn">Measured snow: no data</span>');
  el.innerHTML = bits.join(' · ');
}

let lastItems = [];
function render() {
  renderDays();
  renderStatus();
  const all = state.resorts.map(compute);
  const shown = sortItems(all.filter(passes));
  const hidden = all.length - shown.length;
  lastItems = shown;
  $('#list').innerHTML = shown.map((x, k) => row(x, k + 1)).join('')
    + (hidden ? `<li class="hiddenNote">${hidden} resort${hidden > 1 ? 's' : ''} hidden by filters</li>` : '')
    + (!shown.length ? '<li class="hiddenNote">No resort matches the filters.</li>' : '');
  const n = activeFilterCount();
  const c = $('#filterCount'); c.hidden = !n; c.textContent = n;
  renderMap(shown);
  const s = state.snow;
  $('#snowMeta').innerHTML = s?.fetched_at
    ? `Measured snow file written ${esc(fmtTime(s.fetched_at))} by the <a href="${esc(s.workflow_url || '#')}" target="_blank" rel="noopener">fetch-snow Action</a>. Resort facts checked ${esc(fmtDate(state.resortsMeta.checked))}.`
    : `Measured snow: no data yet. Resort facts checked ${esc(fmtDate(state.resortsMeta.checked))}.`;
}

/* ---------- map ---------- */
let map, markerLayer;
function initMap() {
  if (!window.L) { $('#map').innerHTML = '<p class="nd pad">Map could not load.</p>'; return; }
  map = L.map('map', { zoomControl: false, attributionControl: true }).setView([46.75, 8.35], 7);
  L.control.zoom({ position: 'bottomright' }).addTo(map);
  L.tileLayer('https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.pixelkarte-grau/default/current/3857/{z}/{x}/{y}.jpeg', {
    maxZoom: 18, minZoom: 6,
    attribution: '&copy; <a href="https://www.swisstopo.admin.ch/" target="_blank" rel="noopener">swisstopo</a>',
  }).addTo(map);
  L.circleMarker([47.3779, 8.5403], { radius: 5, color: '#111', weight: 2, fillColor: '#fff', fillOpacity: 1 })
    .bindTooltip('Zürich HB').addTo(map);
  markerLayer = L.layerGroup().addTo(map);
}
function renderMap(items) {
  if (!map) return;
  markerLayer.clearLayers();
  const pts = [];
  items.forEach((x, k) => {
    const { lat, lon } = x.r.location || {};
    if (!isNum(lat) || !isNum(lon)) return;
    pts.push([lat, lon]);
    const cls = k < 3 ? 'top' : x.score === null ? 'na' : '';
    const icon = L.divIcon({ className: '', html: `<div class="pin ${cls}${state.open === x.r.id ? ' sel' : ''}">${k + 1}</div>`, iconSize: [26, 26], iconAnchor: [13, 13] });
    L.marker([lat, lon], { icon, title: x.r.name, zIndexOffset: 1000 - k })
      .on('click', () => openResort(x.r.id, true))
      .bindTooltip(`${esc(x.r.name)} · ${x.score === null ? 'no data' : 'score ' + x.score}`, { direction: 'top', offset: [0, -12] })
      .addTo(markerLayer);
  });
  if (!renderMap.fitted && pts.length) { map.fitBounds(L.latLngBounds(pts).extend([47.3779, 8.5403]), { padding: [20, 20] }); renderMap.fitted = true; }
}

function openResort(id, scroll) {
  state.open = state.open === id && !scroll ? null : id;
  render();
  if (scroll) $(`#r-${CSS.escape(id)}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const x = lastItems.find((y) => y.r.id === id);
  if (map && x && state.open === id && x.r.location) map.panTo([x.r.location.lat, x.r.location.lon]);
}

/* ---------- filters UI ---------- */
const OUT = {
  maxTravel: (v) => (v >= 300 ? 'any' : fmtMin(+v)), minSun: (v) => (+v === 0 ? 'any' : `${v} h`),
  maxGust: (v) => (v >= 120 ? 'any' : `${v} km/h`), minDepth: (v) => (+v === 0 ? 'any' : `${v} cm`),
  minFresh: (v) => (+v === 0 ? 'any' : `${v} cm`), maxPrice: (v) => (v >= 130 ? 'any' : `CHF ${v}`),
  minKm: (v) => (+v === 0 ? 'any' : `${v} km`),
};
function syncForm() {
  const form = $('#filterForm');
  for (const [k, v] of Object.entries(state.filters)) {
    const el = form.elements[k];
    if (!el) continue;
    if (el instanceof RadioNodeList) { for (const r of el) r.checked = r.value === v; } else if (el.type === 'checkbox') el.checked = !!v; else el.value = v;
  }
  form.querySelectorAll('output').forEach((o) => { const k = o.dataset.for; o.textContent = OUT[k](form.elements[k].value); });
}
function readForm() {
  const form = $('#filterForm');
  const F = { ...state.filters };
  for (const k of Object.keys(DEFAULT_FILTERS)) {
    const el = form.elements[k];
    if (!el) continue;
    if (el instanceof RadioNodeList) F[k] = el.value;
    else if (el.type === 'checkbox') F[k] = el.checked;
    else if (el.type === 'range') F[k] = +el.value;
    else F[k] = el.value;
  }
  state.filters = F; saveFilters(); syncForm(); render();
}

function bind() {
  $('#days').addEventListener('click', (e) => {
    const b = e.target.closest('[data-day]'); if (!b) return;
    state.day = +b.dataset.day; render();
  });
  $('#list').addEventListener('click', (e) => {
    if (e.target.closest('a')) return;
    const s = e.target.closest('.sum'); if (!s) return;
    openResort(s.closest('.item').dataset.id, false);
  });
  $('#status').addEventListener('click', (e) => { if (e.target.id === 'retry') loadForecast(); });
  const dlg = $('#filters');
  $('#filterBtn').addEventListener('click', () => { syncForm(); dlg.showModal(); });
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  $('#filterForm').addEventListener('input', readForm);
  $('#filterForm').addEventListener('change', readForm);
  $('#resetFilters').addEventListener('click', () => { state.filters = { ...DEFAULT_FILTERS }; saveFilters(); syncForm(); render(); });
}

async function loadForecast() {
  state.forecastLoading = true; state.forecastError = null; renderStatus();
  try {
    state.forecast = await fetchForecast();
    const t = state.forecast.locations[0]?.daily?.time;
    if (t) state.days = t.filter((d) => d >= zurichDates(1)[0]).slice(0, 7);
  } catch (e) {
    state.forecastError = e.message || String(e);
  } finally {
    state.forecastLoading = false;
    document.body.dataset.forecast = state.forecastError ? 'error' : 'ok'; // used by the browser smoke test
    render();
  }
}

async function main() {
  state.days = zurichDates(7);
  bind(); initMap();
  try {
    const R = await loadJSON('data/resorts.json');
    state.resorts = R.resorts; state.resortsMeta = R.meta || {};
  } catch (e) {
    $('#status').innerHTML = `<span class="warn">Could not load resort data: ${esc(e.message)}</span>`;
    return;
  }
  render();
  const snowP = loadJSON('data/snow.json').then((s) => { state.snow = s; }, (e) => { state.snowError = e.message; });
  const liftsP = loadJSON('data/lifts.json').then((l) => { state.lifts = l; }, (e) => { state.liftsError = e.message; });
  await Promise.all([snowP, liftsP, loadForecast()]);
  render();
}

main();
