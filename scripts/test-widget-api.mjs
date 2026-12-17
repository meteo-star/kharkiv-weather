// Test of GET /api/widget (v1.66.0) in bot/src/index.js, through the real
// fetch handler of the Worker (the 'cloudflare:workers' import is stubbed).
// Compares the answer with the existing Smart path (fetchWeather + findNowIdx)
// and with WeatherNow, and checks the display rules: the rest of today, the
// day's probability as the max of its hours, wet codes without millimetres.
//
//   node scripts/test-widget-api.mjs <path-to-acc-cell.json>
// Without an argument the cell acc:loc:49.9_36.0 is read read-only with wrangler.
// Runs in UTC like the Workers runtime. Makes real requests to Open-Meteo.
process.env.TZ = 'UTC';

import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BOT_SRC = join(ROOT, 'bot', 'src', 'index.js');
const I18N = join(ROOT, 'bot', 'src', 'i18n.js');
const STATS_NS = '32f4dd2c3a4a4d488fbfc92538035c30';
const BUDY = { lat: 49.8913, lon: 36.021, cell: '49.9_36.0' };

let failed = 0;
const assert = (cond, name, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`);
  if (!cond) failed++;
};
const round1 = (v) => (typeof v === 'number' && Number.isFinite(v)) ? Math.round(v * 10) / 10 : null;
const wet = (c) => c != null && ((c >= 51 && c <= 67) || (c >= 71 && c <= 86) || (c >= 95 && c <= 99));

if (new Date().getTimezoneOffset() !== 0) { console.error('Timezone is not UTC; run with TZ=UTC'); process.exit(2); }

const cellJson = process.argv[2]
  ? readFileSync(process.argv[2], 'utf8')
  : execFileSync('npx', ['wrangler', 'kv', 'key', 'get', `acc:loc:${BUDY.cell}`, '--namespace-id', STATS_NS, '--remote'],
      { cwd: join(ROOT, 'bot'), encoding: 'utf8', windowsHide: true, shell: process.platform === 'win32' });
const cell = JSON.parse(cellJson);
const cellSamples = cell.records.filter(r => r && r.actual).length;

const src = readFileSync(BOT_SRC, 'utf8');
const stubRe = /import\s*\{\s*WorkerEntrypoint\s*\}\s*from\s*['"]cloudflare:workers['"];?/;
const patched = src
  .replace(stubRe, 'class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }')
  .replace(/from\s*['"]\.\/i18n\.js['"]/, `from ${JSON.stringify(pathToFileURL(I18N).href)}`)
  .replace(/from\s*['"]\.\/stations\.js['"]/, `from ${JSON.stringify(pathToFileURL(join(ROOT, 'bot', 'src', 'stations.js')).href)}`)
  + '\nexport { fetchWeather, findNowIdx, placeFromNominatim };\n';
const tmpFile = join(tmpdir(), `meteo-widget-api-test-${process.pid}.mjs`);
writeFileSync(tmpFile, patched);
let mod;
try { mod = await import(pathToFileURL(tmpFile).href); } finally { unlinkSync(tmpFile); }

const realFetch = globalThis.fetch;
const memo = new Map();
let upstreamCalls = 0;
const memoFetch = async (url, init) => {
  upstreamCalls++;
  const key = String(url);
  if (!memo.has(key)) {
    const r = await realFetch(url, init);
    memo.set(key, { status: r.status, body: await r.text() });
  }
  const m = memo.get(key);
  return new Response(m.body, { status: m.status });
};
globalThis.fetch = memoFetch;

function makeEnv(initial) {
  const store = new Map(Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)]));
  return {
    STATS: {
      async get(key, opts) { const v = store.get(key); if (v == null) return null; return (opts && opts.type === 'json') ? JSON.parse(v) : v; },
      async put(key, value) { store.set(key, value); }
    }
  };
}
const makeCtx = () => { const p = []; return { waitUntil(x) { p.push(x); }, async settle() { await Promise.all(p); } }; };
const env = makeEnv({ [`acc:loc:${BUDY.cell}`]: cell, 'acc:registry': { locations: [] } });
const callApi = async (qs, e = env) => {
  const ctx = makeCtx();
  const res = await mod.default.fetch(new Request(`https://meteo-star-bot.example/api/widget${qs}`), e, ctx);
  await ctx.settle();
  return { status: res.status, body: await res.json() };
};

// ============ 1. Budy through the HTTP route ============
const { status, body: w } = await callApi(`?lat=${BUDY.lat}&lon=${BUDY.lon}`);
console.log(`now: ${JSON.stringify(w.now)}`);
console.log(`days: ${JSON.stringify(w.days && w.days.map(x => [x.date, x.tMin, x.tMax, x.code, x.p, x.mm]))}`);
assert(status === 200 && w.ok === true, 'Budy: HTTP 200, ok:true', String(status));
assert(w.source === 'smart' && w.cell === BUDY.cell && w.samples === cellSamples, 'Budy: smart, cell 49.9_36.0, samples', `${w.source}/${w.cell}/${w.samples}`);
assert(Array.isArray(w.hours) && w.hours.length === 24, 'hours: 24 entries', String(w.hours && w.hours.length));
assert(Array.isArray(w.days) && w.days.length === 5, 'days: 5 entries', String(w.days && w.days.length));
assert(w.hours[0].time === w.now.time, 'hours start at the current hour');
assert(w.days.every(x => /^\d{2}:\d{2}$/.test(x.sunrise || '') && /^\d{2}:\d{2}$/.test(x.sunset || '')), 'days: sunrise/sunset as HH:MM');
// v1.70.0: near Kharkiv the station report is credited too.
assert(typeof w.credit === 'string' && w.credit.startsWith('Open-Meteo.com, CC BY 4.0'), 'credit present');

// ============ 2. Same values as the existing Smart path and WeatherNow ============
const fc = await mod.fetchWeather(BUDY.lat, BUDY.lon, { source: 'smart' }, env);
const idx = mod.findNowIdx(fc.hourly.time, fc.utcOffsetSec);
assert(w.now.t === round1(fc.hourly.temperature_2m[idx]), 'now.t = existing Smart path', `${w.now.t}`);
assert(w.now.time === fc.hourly.time[idx], 'now.time = hourly.time[nowIdx]');
const wn = await new mod.WeatherNow(makeCtx(), env).now(BUDY.lat, BUDY.lon);
assert(wn.ok && wn.t === w.now.t && wn.feels === w.now.feels, 'now matches WeatherNow (t, feels)', `${wn.t}/${wn.feels}`);
assert(w.days[0].tMin === round1(fc.daily.temperature_2m_min[0]) && w.days[1].tMax === round1(fc.daily.temperature_2m_max[1]),
  'days tMin/tMax = daily Smart values');

// ============ 3. Display rules ============
const today = fc.daily.time[0];
let restMax = null;
for (let i = idx; i < fc.hourly.time.length; i++) {
  if (!fc.hourly.time[i].startsWith(today)) continue;
  const p = fc.hourly.precipitation_probability[i];
  if (typeof p === 'number' && (restMax == null || p > restMax)) restMax = p;
}
assert(w.days[0].p === (restMax == null ? null : Math.round(restMax)), 'today p = max of the remaining hours', `${w.days[0].p} vs ${restMax}`);
let downgradeOk = true;
for (let j = 0; j < w.hours.length; j++) {
  const i = idx + j;
  const raw = fc.hourly.weather_code[i];
  const mm = fc.hourly.precipitation[i] || 0;
  const expect = (wet(raw) && mm < 0.1) ? 3 : Math.round(raw);
  if (w.hours[j].code !== expect) { downgradeOk = false; console.log('  code', w.hours[j].time, raw, mm, w.hours[j].code); }
}
assert(downgradeOk, 'hour codes: wet code with < 0.1 mm shown as cloudy (3)');
assert(w.days.slice(1).every(x => !(wet(x.code) && x.mm <= 0.5)), 'day codes: no wet code with <= 0.5 mm');

// ============ 4. Cache, errors ============
const before = upstreamCalls;
const again = await callApi(`?lat=${BUDY.lat}&lon=${BUDY.lon}`);
assert(again.body.at === w.at && upstreamCalls === before, 'cache: repeated call served from memory');
const bad = await callApi('?lat=abc&lon=36');
assert(bad.status === 400 && bad.body.error === 'invalid_coords', 'invalid coordinates -> 400 invalid_coords');
const none = await callApi('');
assert(none.status === 400 && none.body.error === 'invalid_coords', 'missing coordinates -> 400 invalid_coords');

// ============ 5. Source choice (v1.68.0) ============
const ec = await callApi(`?lat=${BUDY.lat}&lon=${BUDY.lon}&src=ecmwf`);
const fcEc = await mod.fetchWeather(BUDY.lat, BUDY.lon, { source: 'ecmwf' }, env);
const idxEc = mod.findNowIdx(fcEc.hourly.time, fcEc.utcOffsetSec);
assert(ec.status === 200 && ec.body.ok && ec.body.source === 'ecmwf', 'src=ecmwf: 200, source ecmwf', `${ec.status}/${ec.body.source}`);
assert(ec.body.now.t === round1(fcEc.hourly.temperature_2m[idxEc]), 'src=ecmwf: now.t = the ECMWF path', `${ec.body.now.t}`);
assert(ec.body.hours.length === 24 && ec.body.days.length === 5, 'src=ecmwf: 24 hours, 5 days');
assert(ec.body.at !== w.at, 'src=ecmwf: its own cache entry, not the Smart one');
const av = await callApi(`?lat=${BUDY.lat}&lon=${BUDY.lon}&src=avg`);
assert(av.status === 200 && av.body.source === 'avg', 'src=avg: 200, source avg', av.body.source);
const sm = await callApi(`?lat=${BUDY.lat}&lon=${BUDY.lon}&src=smart`);
assert(sm.body.at === w.at && sm.body.source === 'smart', 'src=smart: the same answer as no src (cache shared)');
const mf = await callApi(`?lat=${BUDY.lat}&lon=${BUDY.lon}&src=mf`);
assert(mf.status === 200 && mf.body.ok && mf.body.days.length === 5, 'src=mf: 200 with 5 days (no probability is fine)', `p=${mf.body.days && mf.body.days[1].p}`);
const bogus = await callApi(`?lat=${BUDY.lat}&lon=${BUDY.lon}&src=bogus`);
assert(bogus.status === 400 && bogus.body.error === 'invalid_source', 'unknown src -> 400 invalid_source');

// ============ v1.72.0: the settlement from OpenStreetMap ============
const pf = mod.placeFromNominatim;
assert(pf({ address: { road: 'Shevchenka', town: 'Budy', municipality: 'Pivdenne hromada' } }) === 'Budy', 'place: the town, not the street or the hromada');
assert(pf({ address: { suburb: 'University Hill', city: 'Kharkiv', municipality: 'Kharkiv hromada' } }) === 'Kharkiv', 'place: the city, not its district');
assert(pf({ address: { village: 'Pivdenne', hamlet: 'X' } }) === 'Pivdenne', 'place: a village before a hamlet');
assert(pf({ address: { municipality: 'Some hromada', county: 'Y' } }) === null && pf({}) === null && pf(null) === null, 'place: none when there is no settlement');
const nominatimCalls = () => [...memo.keys()].filter(k => k.startsWith('https://nominatim.openstreetmap.org/')).length;
const placeEnv = makeEnv({ [`acc:loc:${BUDY.cell}`]: cell, 'acc:registry': { locations: [] } });
const plain = await callApi(`?lat=${BUDY.lat}&lon=${BUDY.lon}`, placeEnv);
assert(!('place' in plain.body) && nominatimCalls() === 0, 'no lang: no place field and no request to OpenStreetMap');
const named = await callApi(`?lat=${BUDY.lat}&lon=${BUDY.lon}&lang=en`, placeEnv);
assert(named.status === 200 && named.body.ok && named.body.place === 'Budy', 'lang=en: place Budy', String(named.body.place));
const ru = await callApi(`?lat=${BUDY.lat}&lon=${BUDY.lon}&lang=ru-UA`, placeEnv);
assert(ru.body.place === 'Буды', 'lang=ru-UA: place in Russian', String(ru.body.place));
const stored = await placeEnv.STATS.get('place:49.89_36.02:en', { type: 'json' });
assert(stored && stored.name === 'Budy', 'the name is kept in KV under place:<lat2>_<lon2>:<lang>');
const placeCallsBefore = nominatimCalls();
const placeAgain = await callApi(`?lat=${BUDY.lat}&lon=${BUDY.lon}&lang=en`, placeEnv);
assert(placeAgain.body.place === 'Budy' && nominatimCalls() === placeCallsBefore, 'second ask: from the cache, no new request');
const odd = await callApi(`?lat=${BUDY.lat}&lon=${BUDY.lon}&lang=<x>`, placeEnv);
assert(odd.body.place === 'Budy', 'a bad lang falls back to en');

globalThis.fetch = async () => { throw new Error('network down'); };
const down = await callApi('?lat=10&lon=10', makeEnv({}));
assert(down.status === 502 && down.body.ok === false && down.body.error === 'upstream', 'rejecting upstream -> 502 upstream, no exception');
globalThis.fetch = realFetch;

console.log(failed ? `\n${failed} FAIL` : '\nALL PASS');
process.exitCode = failed ? 1 : 0;
