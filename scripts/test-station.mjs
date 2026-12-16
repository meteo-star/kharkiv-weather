// Test of the station correction (v1.70.0) in bot/src/index.js: the SYNOP
// parser, the weight, the distance rule, applyStationCorrection on a made-up
// forecast, and then the real chain (ogimet + Open-Meteo) through fetchWeather,
// GET /api/station and GET /api/widget for Budy (near) and Kyiv (far).
//
//   node scripts/test-station.mjs [<path-to-acc-cell.json>]
// The cell file is optional: without it Smart runs with no weights (plain mean),
// which is enough to check the correction itself. Runs in UTC like Workers.
process.env.TZ = 'UTC';

import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BOT_SRC = join(ROOT, 'bot', 'src', 'index.js');
const I18N = join(ROOT, 'bot', 'src', 'i18n.js');
const BUDY = { lat: 49.8913, lon: 36.021, cell: '49.9_36.0' };
const KYIV = { lat: 50.45, lon: 30.52 };

let failed = 0;
const assert = (cond, name, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`);
  if (!cond) failed++;
};
const near = (a, b, eps = 1e-6) => typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= eps;

if (new Date().getTimezoneOffset() !== 0) { console.error('Timezone is not UTC; run with TZ=UTC'); process.exit(2); }

const src = readFileSync(BOT_SRC, 'utf8');
const stubRe = /import\s*\{\s*WorkerEntrypoint\s*\}\s*from\s*['"]cloudflare:workers['"];?/;
const patched = src
  .replace(stubRe, 'class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }')
  .replace(/from\s*['"]\.\/i18n\.js['"]/, `from ${JSON.stringify(pathToFileURL(I18N).href)}`)
  + '\nexport { parseSynopLatest, stationWeight, stationDistanceKm, stationDistanceFactor, applyStationCorrection,'
  + ' getStationCorrection, getStationData, stationKyivLocal, fetchWeather, fetchWeatherBase, findNowIdx, STATION };\n';
const tmpFile = join(tmpdir(), `meteo-station-test-${process.pid}.mjs`);
writeFileSync(tmpFile, patched);
let mod;
try { mod = await import(pathToFileURL(tmpFile).href); } finally { unlinkSync(tmpFile); }

// ============ 1. SYNOP parser ============
const synop = [
  '34300,2026,12,16,03,00,AAXX 16031 34300 41540 8//00 11071 21082 30085 40273 58006 71011 885//==',
  '34300,2026,12,16,06,00,AAXX 16061 34300 43960 7//00 11063 21074 30093 40281 53008 87030 333 21088 47021==',
  '34300,2026,12,16,09,00,AAXX 16091 34300 NIL==',
  '34300,2026,07,01,12,00,AAXX 01121 34300 41560 10203 10284 20150 30010 40120 333 10301==',
  '34301,2026,12,16,12,00,AAXX 16121 34301 41540 8//00 10500 21082==',
  'garbage line'
].join('\n');
const last = mod.parseSynopLatest(synop, '34300');
assert(last && last.t === -6.3 && last.ms === Date.UTC(2026, 11, 16, 6, 0), 'parser: newest report with a temperature, 06Z -6.3', JSON.stringify(last));
const summer = mod.parseSynopLatest(synop.split('\n')[3], '34300');
assert(summer && summer.t === 28.4, 'parser: Nddff "10203" is not taken for 1sTTT, +28.4', JSON.stringify(summer));
assert(mod.parseSynopLatest('34300,2026,12,16,09,00,AAXX 16091 34300 NIL==', '34300') === null, 'parser: NIL report gives null');
assert(mod.parseSynopLatest('', '34300') === null, 'parser: empty text gives null');

// ============ 2. Weight, distance ============
assert(mod.stationWeight(0) === 1, 'weight: 1 at the report hour');
assert(near(mod.stationWeight(3), Math.exp(-0.25)) && near(mod.stationWeight(6), Math.exp(-1)), 'weight: exp(-(k/6)^2) at 3 h and 6 h');
assert(mod.stationWeight(12) > 0 && mod.stationWeight(12.5) === 0 && mod.stationWeight(-1) === 0, 'weight: 0 before the report and after 12 h');
const dBudy = mod.stationDistanceKm(BUDY.lat, BUDY.lon);
assert(dBudy > 15 && dBudy < 22 && mod.stationDistanceFactor(dBudy) === 1, 'distance: Budy about 19 km, full correction', dBudy.toFixed(1));
assert(near(mod.stationDistanceFactor(37.5), 0.5) && mod.stationDistanceFactor(50.1) === 0, 'distance: half at 37.5 km, none past 50 km');
assert(mod.stationDistanceFactor(mod.stationDistanceKm(KYIV.lat, KYIV.lon)) === 0, 'distance: Kyiv gets nothing');
assert(mod.stationKyivLocal(Date.UTC(2026, 11, 16, 6, 0)) === '2026-12-16T08:00', 'Kyiv wall clock of 06Z in December is 08:00');

// ============ 3. applyStationCorrection on a made-up forecast ============
{
  const time = [], t = [], f = [];
  for (let d = 16; d <= 17; d++) for (let h = 0; h < 24; h++) {
    time.push(`2026-12-${d}T${String(h).padStart(2, '0')}:00`);
    const v = -9 + 3 * Math.sin((h - 9) / 24 * 2 * Math.PI); // min near 03, max near 15
    t.push(v); f.push(v - 4);
  }
  const fc = {
    utcOffsetSec: 7200,
    hourly: { time, temperature_2m: t.slice(), apparent_temperature: f.slice() },
    daily: { time: ['2026-12-16', '2026-12-17'], temperature_2m_max: [-5.5, -5.5], temperature_2m_min: [-12.5, -12.5] }
  };
  const corr = { delta: 2.5, obsMs: Date.UTC(2026, 11, 16, 6, 0), obsT: -6.3 }; // 08:00 Kyiv
  mod.applyStationCorrection(fc, corr);
  const at = (hh) => time.indexOf(`2026-12-16T${hh}:00`);
  assert(fc.hourly.temperature_2m.slice(0, at('08')).every((v, i) => v === t[i]), 'hours before the report are untouched');
  assert(near(fc.hourly.temperature_2m[at('08')] - t[at('08')], 2.5), 'report hour: full shift');
  assert(near(fc.hourly.temperature_2m[at('11')] - t[at('11')], 2.5 * Math.exp(-0.25)), '3 h later: 78 % of it');
  assert(near(fc.hourly.apparent_temperature[at('14')] - f[at('14')], 2.5 * Math.exp(-1)), 'feels-like moves with the temperature');
  assert(fc.hourly.temperature_2m[at('21')] === t[at('21')], '13 h later: untouched');
  let bMax = -Infinity, aMax = -Infinity, bMin = Infinity, aMin = Infinity;
  for (let i = 0; i < 24; i++) { bMax = Math.max(bMax, t[i]); aMax = Math.max(aMax, fc.hourly.temperature_2m[i]); bMin = Math.min(bMin, t[i]); aMin = Math.min(aMin, fc.hourly.temperature_2m[i]); }
  assert(near(fc.daily.temperature_2m_max[0], -5.5 + (aMax - bMax)) && aMax > bMax, 'today max moves with the hourly max', `${fc.daily.temperature_2m_max[0].toFixed(2)}`);
  assert(near(fc.daily.temperature_2m_min[0], -12.5 + (aMin - bMin)), 'today min moves only as much as the hourly min', `${fc.daily.temperature_2m_min[0].toFixed(2)}`);
  assert(fc.daily.temperature_2m_max[1] === -5.5 && fc.daily.temperature_2m_min[1] === -12.5, 'tomorrow is untouched');
  assert(fc.station && fc.station.delta === 2.5, 'fc.station records the shift');
}

// ============ 4. The site's mirror (app.js) gives the same shift ============
{
  const app = readFileSync(join(ROOT, 'app.js'), 'utf8');
  const a = app.indexOf('const STATION_DECAY_H = 6;');
  const b = app.indexOf('// Конверсия server-формата', a);
  if (a < 0 || b < 0) throw new Error('station block not found in app.js');
  let renders = 0;
  const site = new Function('stubs', `
    const BOT_API_BASE = 'https://bot.example';
    let currentLocation = { lat: ${BUDY.lat}, lon: ${BUDY.lon} };
    let currentSourceId = 'smart';
    const renderAll = stubs.renderAll;
    const fetch = stubs.fetch;
    ${app.slice(a, b)}
    return { applyStationCorrection, fetchStationFromServer, stationWeight,
      get state() { return STATION_STATE; }, set state(v) { STATION_STATE = v; },
      moveTo(lat, lon) { currentLocation = { lat, lon }; } };
  `)({
    renderAll: () => { renders++; },
    fetch: async () => new Response(JSON.stringify({ ok: true, correction: { delta: 2.5, obsLocal: '2026-12-16T08:00', obsT: -6.3 } }))
  });
  assert(site.stationWeight(3) === mod.stationWeight(3) && site.stationWeight(12.5) === 0, 'site: the same weight as the bot');
  await site.fetchStationFromServer(BUDY.lat, BUDY.lon);
  assert(site.state && site.state.delta === 2.5 && site.state.key === '49.89_36.02' && renders === 1, 'site: /api/station answer stored, Smart re-rendered once');
  await site.fetchStationFromServer(BUDY.lat, BUDY.lon);
  assert(renders === 1, 'site: the same answer again does not re-render');

  const curve = (d, h) => -9 + 3 * Math.sin((h - 9) / 24 * 2 * Math.PI) + (d - 16);
  const mkDays = () => [16, 17].map(d => ({
    date: `${d}.12.2026`, max: d === 16 ? -6 : -5, min: d === 16 ? -12 : -11,
    hourly: Array.from({ length: 24 }, (_, h) => ({ h, t: Math.round(curve(d, h)), feels: Math.round(curve(d, h) - 4) }))
  }));
  const days = site.applyStationCorrection(mkDays());
  const raw = mkDays();
  // The bot on the same hours, unrounded.
  const time = [], t = [];
  for (const d of [16, 17]) for (let h = 0; h < 24; h++) { time.push(`2026-12-${d}T${String(h).padStart(2, '0')}:00`); t.push(curve(d, h)); }
  const fcBot = { utcOffsetSec: 7200, hourly: { time, temperature_2m: t.slice() }, daily: { time: ['2026-12-16', '2026-12-17'] } };
  mod.applyStationCorrection(fcBot, { delta: 2.5, obsMs: Date.UTC(2026, 11, 16, 6, 0), obsT: -6.3 });
  let maxGap = 0, beforeOk = true;
  for (let i = 0; i < 48; i++) {
    const day = days[Math.floor(i / 24)].hourly[i % 24];
    maxGap = Math.max(maxGap, Math.abs(day.t - fcBot.hourly.temperature_2m[i]));
    if (i < 8 && day.t !== raw[0].hourly[i].t) beforeOk = false;
  }
  assert(beforeOk, 'site: hours before the report are untouched');
  assert(maxGap <= 1.0, 'site and bot agree hour by hour (whole degrees on the site)', `max gap ${maxGap.toFixed(2)}`);
  assert(days[0].hourly[8].t === Math.round(raw[0].hourly[8].t + 2.5), 'site: report hour gets the full shift');
  assert(days[0].stationApplied === true && days[0].max >= raw[0].max && days[1].max === raw[1].max, 'site: today max moved up, tomorrow untouched');
  site.moveTo(50.45, 30.52);
  const elsewhere = site.applyStationCorrection(mkDays());
  assert(JSON.stringify(elsewhere) === JSON.stringify(mkDays()), 'site: a correction for another place is not applied');
}

// ============ 5. Real chain: ogimet + Open-Meteo ============
const cell = process.argv[2] ? JSON.parse(readFileSync(process.argv[2], 'utf8')) : null;
const kv = new Map(cell ? [[`acc:loc:${BUDY.cell}`, JSON.stringify(cell)]] : []);
const env = {
  STATS: {
    async get(key, opts) { const v = kv.get(key); if (v == null) return null; return (opts && opts.type === 'json') ? JSON.parse(v) : v; },
    async put(key, value) { kv.set(key, value); }
  }
};
const makeCtx = () => { const p = []; return { waitUntil(x) { p.push(x); }, async settle() { await Promise.all(p); } }; };
const call = async (path) => {
  const ctx = makeCtx();
  const res = await mod.default.fetch(new Request(`https://meteo-star-bot.example${path}`), env, ctx);
  await ctx.settle();
  return { status: res.status, body: await res.json() };
};

const data = await mod.getStationData();
if (!data) {
  console.log('WARN  no fresh station report or no network: the live part is skipped');
} else {
  const ageH = (Date.now() - data.obs.ms) / 3600000;
  console.log(`station: ${new Date(data.obs.ms).toISOString()} t=${data.obs.t} (${ageH.toFixed(1)} h ago)`);
  assert(ageH >= 0 && ageH <= 6, 'live: the newest report is at most 6 h old');

  const st = await call(`/api/station?lat=${BUDY.lat}&lon=${BUDY.lon}`);
  const c = st.body.correction;
  console.log(`/api/station Budy: ${JSON.stringify(c)}`);
  assert(st.status === 200 && st.body.ok && st.body.station.id === '34300', 'api/station Budy: 200, station 34300');
  assert(c && /^\d{4}-\d{2}-\d{2}T\d{2}:00$/.test(c.obsLocal) && c.factor === 1 && near(c.delta, c.raw, 0.011), 'api/station Budy: correction with Kyiv hour, full factor');
  assert(c && near(c.obsT - c.fcT, c.raw, 0.06), 'api/station: raw = report - Smart at the station');

  const base = await mod.fetchWeatherBase(BUDY.lat, BUDY.lon, { source: 'smart' }, env);
  const corr = await mod.fetchWeather(BUDY.lat, BUDY.lon, { source: 'smart' }, env);
  const obsIso = c ? c.obsLocal : '';
  const io = corr.hourly.time.indexOf(obsIso);
  if (io >= 0) {
    assert(near(corr.hourly.temperature_2m[io] - base.hourly.temperature_2m[io], c.delta, 0.011), 'fetchWeather smart: report hour shifted by the delta',
      `${base.hourly.temperature_2m[io].toFixed(1)} -> ${corr.hourly.temperature_2m[io].toFixed(1)}`);
    if (io > 0) assert(corr.hourly.temperature_2m[io - 1] === base.hourly.temperature_2m[io - 1], 'fetchWeather smart: the hour before the report is untouched');
  } else {
    console.log('note: the report hour is yesterday, so it is not in the forecast hours');
  }
  const avgBase = await mod.fetchWeatherBase(BUDY.lat, BUDY.lon, { source: 'avg' }, env);
  const avg = await mod.fetchWeather(BUDY.lat, BUDY.lon, { source: 'avg' }, env);
  assert(JSON.stringify(avg.hourly.temperature_2m) === JSON.stringify(avgBase.hourly.temperature_2m) && !avg.station, 'avg is not corrected');

  const w = await call(`/api/widget?lat=${BUDY.lat}&lon=${BUDY.lon}`);
  const ni = mod.findNowIdx(corr.hourly.time, corr.utcOffsetSec);
  console.log(`widget now: ${JSON.stringify(w.body.now)} station: ${JSON.stringify(w.body.station)}`);
  assert(w.status === 200 && w.body.station && w.body.station.id === '34300', 'api/widget Budy: station field present');
  assert(near(w.body.now.t, Math.round(corr.hourly.temperature_2m[ni] * 10) / 10, 0.051), 'api/widget now.t = corrected Smart');
  assert(/ogimet/.test(w.body.credit), 'api/widget credit names the station source');

  const far = await call(`/api/station?lat=${KYIV.lat}&lon=${KYIV.lon}`);
  assert(far.status === 200 && far.body.correction === null && far.body.distKm > 400, 'api/station Kyiv: no correction', String(far.body.distKm));
  const wf = await call(`/api/widget?lat=${KYIV.lat}&lon=${KYIV.lon}`);
  assert(wf.status === 200 && wf.body.station === null && wf.body.credit === 'Open-Meteo.com, CC BY 4.0', 'api/widget Kyiv: no station, plain credit');
}
const bad = await call('/api/station?lat=abc&lon=36');
assert(bad.status === 400 && bad.body.error === 'invalid_coords', 'api/station: bad coordinates -> 400');

console.log(failed ? `\n${failed} FAILED` : '\nALL PASS');
process.exit(failed ? 1 : 0);
