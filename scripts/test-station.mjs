// Test of the station correction (v1.70.0, any station since v1.73.0) and the
// station skill (v1.73.0) in bot/src/index.js: the SYNOP parser, the weight,
// the station lookup and distance rule, applyStationCorrection and
// applyStationSkill on made-up forecasts, the site's mirror in app.js, and
// then the real chain (ogimet + Open-Meteo) through fetchWeather,
// GET /api/station and GET /api/widget for Budy (near 34300 Kharkiv) and a
// point in the Atlantic (no station).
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
const SEA = { lat: 0, lon: -30 };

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
  .replace(/from\s*['"]\.\/stations\.js['"]/, `from ${JSON.stringify(pathToFileURL(join(ROOT, 'bot', 'src', 'stations.js')).href)}`)
  + '\nexport { parseSynopLatest, parseSynopAll, stationWeight, stationDistanceKm, stationDistanceFactor, applyStationCorrection,'
  + ' getStationCorrection, getStationData, findStationData, nearbyStations, stationLocalIso, computeStationSkill,'
  + ' stationSkillMean, applyStationSkill, getStationSkill, getSmartConfig, fetchWeather, fetchWeatherBase, findNowIdx, WEATHER_MODELS };\n';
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
const all = mod.parseSynopAll(synop, '34300');
assert(all.size === 3 && all.get(Date.UTC(2026, 11, 16, 3, 0)) === -7.1, 'parser: every report with a temperature, other stations left out', String(all.size));
const us = mod.parseSynopLatest('72503,2026,12,17,06,51,AAXX 17064 72503 32966 70806 10044 20022 30106==\n72503,2026,12,17,07,30,AAXX 17074 72503 32966 70806 10050 20022==', '72503');
assert(us && us.ms === Date.UTC(2026, 11, 17, 7, 0) && us.t === 4.4, 'parser: a US report at 06:51 counts for 07:00, one at 07:30 for no hour', JSON.stringify(us));

// ============ 2. Weight, distance ============
assert(mod.stationWeight(0) === 1, 'weight: 1 at the report hour');
assert(near(mod.stationWeight(3), Math.exp(-0.25)) && near(mod.stationWeight(6), Math.exp(-1)), 'weight: exp(-(k/6)^2) at 3 h and 6 h');
assert(mod.stationWeight(12) > 0 && mod.stationWeight(12.5) === 0 && mod.stationWeight(-1) === 0, 'weight: 0 before the report and after 12 h');
const nb = mod.nearbyStations(BUDY.lat, BUDY.lon);
const dBudy = nb.length ? nb[0].distKm : NaN;
assert(nb.length >= 1 && nb[0].id === '34300', 'lookup: the nearest station to Budy is 34300 Kharkiv', nb.map(s => `${s.id} ${s.distKm.toFixed(1)}`).join(', '));
assert(dBudy > 15 && dBudy < 22 && mod.stationDistanceFactor(dBudy) === 1, 'distance: Budy about 19 km, full correction', dBudy.toFixed(1));
assert(near(mod.stationDistanceKm(BUDY.lat, BUDY.lon, nb[0]), dBudy), 'distance: the same from stationDistanceKm');
assert(nb.every((s, i) => s.distKm <= 50 && (i === 0 || s.distKm >= nb[i - 1].distKm)), 'lookup: within 50 km, nearest first');
assert(near(mod.stationDistanceFactor(37.5), 0.5) && mod.stationDistanceFactor(50.1) === 0, 'distance: half at 37.5 km, none past 50 km');
const kyivNb = mod.nearbyStations(KYIV.lat, KYIV.lon);
assert(kyivNb.length >= 1 && kyivNb[0].distKm < 20, 'lookup: Kyiv has its own station now', kyivNb.map(s => `${s.id} ${s.distKm.toFixed(1)}`).join(', '));
assert(mod.nearbyStations(SEA.lat, SEA.lon).length === 0, 'lookup: none in the middle of the Atlantic');
assert(mod.nearbyStations(NaN, 10).length === 0 && mod.nearbyStations(91, 0).length === 0, 'lookup: bad coordinates give none');
assert(mod.stationLocalIso(Date.UTC(2026, 11, 16, 6, 0), 7200) === '2026-12-16T08:00', 'the wall clock of 06Z at UTC+2 is 08:00');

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
  const corr = { delta: 2.5, obsMs: Date.UTC(2026, 11, 16, 6, 0), obsT: -6.3, stationId: '34300' }; // 08:00 Kyiv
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
  assert(fc.station && fc.station.delta === 2.5 && fc.station.id === '34300', 'fc.station records the shift and the station');
}

// ============ 3b. Station skill ============
{
  const M = mod.WEATHER_MODELS;
  // 60 reports every 6 h over 15 days; member k is off by (k - 3) degrees
  // plus noise that grows with k.
  const now = Date.UTC(2026, 11, 17, 12, 0);
  const reports = new Map();
  const hourly = { time: [] };
  for (const m of M) hourly[`temperature_2m_previous_day1_${m}`] = [];
  for (let j = 0; j < 60; j++) {
    const ms = now - (j + 1) * 6 * 3600000;
    const t = -5 + 3 * Math.sin(j);
    reports.set(ms, t);
    hourly.time.push(new Date(ms).toISOString().slice(0, 16));
    M.forEach((m, k) => hourly[`temperature_2m_previous_day1_${m}`].push(t + (k - 3) + (j % 2 ? 1 : -1) * 0.2 * k));
  }
  const sk = mod.computeStationSkill(reports, hourly, now);
  assert(sk && sk.n === 60 && Object.keys(sk.models).length === 8, 'skill: 60 reports, all 8 members', sk && String(sk.n));
  assert(sk && near(sk.models[M[0]].bias, -1.5, 0.001) && near(sk.models[M[7]].bias, 2, 0.001), 'skill: half of each member\'s mean error', sk && `${sk.models[M[0]].bias} ${sk.models[M[7]].bias}`);
  assert(sk && near(sk.models[M[0]].w, 4, 0.001) && sk.models[M[7]].w < sk.models[M[1]].w, 'skill: weight 1 / (MSE + 0.25), the noisier member weighs less', sk && `${sk.models[M[0]].w} ${sk.models[M[7]].w}`);
  const shifted = new Map([...reports].map(([ms, t]) => [ms - 9 * 60000, t]));
  const skShifted = mod.computeStationSkill(shifted, hourly, now);
  assert(skShifted && skShifted.n === 60 && near(skShifted.models[M[0]].bias, -1.5, 0.001), 'skill: reports at hh:51 find their hour');
  const few = new Map([...reports].slice(0, 39));
  assert(mod.computeStationSkill(few, hourly, now) === null, 'skill: fewer than 40 reports teach nothing');
  const old = mod.computeStationSkill(reports, hourly, now + 40 * 86400000);
  assert(old === null, 'skill: reports older than 30 days do not count');
  const one = Object.fromEntries(M.map((m, k) => [m, 10 + (k - 3)]));
  const plain = mod.stationSkillMean(one, Object.fromEntries(M.map(m => [m, { bias: 0, w: 1 }])));
  assert(near(plain, 10.5), 'skill mean: equal weights and no bias give the plain mean', String(plain));
  const fixed = mod.stationSkillMean(one, Object.fromEntries(M.map((m, k) => [m, { bias: k - 3, w: 1 + k }])));
  assert(near(fixed, 10), 'skill mean: members minus their bias, weighted', String(fixed));
  assert(mod.stationSkillMean({ [M[0]]: 1, [M[1]]: 2, [M[2]]: 3 }, sk.models) === null, 'skill mean: fewer than 4 members give null');

  // applyStationSkill on a made-up Smart forecast that is the plain mean of
  // its members: every member is known to be 2 degrees too warm, so at
  // factor 1 Smart moves down by 2, at 0.5 by 1.
  const time = [], t = [], f = [], mt = Object.fromEntries(M.map(m => [m, []]));
  for (let h = 0; h < 48; h++) {
    time.push(`2026-12-${16 + Math.floor(h / 24)}T${String(h % 24).padStart(2, '0')}:00`);
    const v = -6 + 3 * Math.sin((h - 9) / 24 * 2 * Math.PI);
    t.push(v); f.push(v - 4);
    M.forEach(m => mt[m].push(v));
  }
  const skill = { n: 100, models: Object.fromEntries(M.map(m => [m, { bias: 2, w: 1 }])) };
  const mk = () => {
    const fc = { utcOffsetSec: 7200, hourly: { time, temperature_2m: t.slice(), apparent_temperature: f.slice() },
      daily: { time: ['2026-12-16', '2026-12-17'], temperature_2m_max: [-2.5, -2.5], temperature_2m_min: [-9.5, -9.5] } };
    Object.defineProperty(fc, 'memberTemps', { value: mt, enumerable: false });
    return fc;
  };
  const full = mod.applyStationSkill(mk(), skill, 1, '34300');
  assert(full.hourly.temperature_2m.every((v, i) => near(v, t[i] - 2)), 'apply skill: factor 1 moves every hour by the learned bias');
  assert(full.hourly.apparent_temperature.every((v, i) => near(v, f[i] - 2)), 'apply skill: feels-like moves with it');
  assert(near(full.daily.temperature_2m_max[0], -4.5) && near(full.daily.temperature_2m_min[1], -11.5), 'apply skill: day max/min move with the hours');
  assert(full.stationSkill && full.stationSkill.id === '34300' && full.stationSkill.factor === 1, 'apply skill: fc.stationSkill records it');
  assert(!Object.keys(full).includes('memberTemps') && !JSON.stringify(full).includes('memberTemps'), 'memberTemps stays out of JSON');
  const halfway = mod.applyStationSkill(mk(), skill, 0.5, '34300');
  assert(halfway.hourly.temperature_2m.every((v, i) => near(v, t[i] - 1)), 'apply skill: factor 0.5 moves half way');
  const none = mod.applyStationSkill(mk(), skill, 0, '34300');
  assert(none.hourly.temperature_2m.every((v, i) => v === t[i]) && !none.stationSkill, 'apply skill: factor 0 changes nothing');
  const noSkill = mod.applyStationSkill(mk(), null, 1, '34300');
  assert(noSkill.hourly.temperature_2m.every((v, i) => v === t[i]), 'apply skill: no skill changes nothing');
}

// ============ 4. The site's mirror (app.js) gives the same shift ============
{
  const app = readFileSync(join(ROOT, 'app.js'), 'utf8');
  const a = app.indexOf('const STATION_DECAY_H = 6;');
  const b = app.indexOf('// Конверсия server-формата', a);
  if (a < 0 || b < 0) throw new Error('station block not found in app.js');
  let renders = 0;
  const a0 = app.lastIndexOf('// v1.70.0: station correction', a);
  let answer = { ok: true, factor: 1, correction: { delta: 2.5, obsTime: '2026-12-16T06:00:00.000Z', obsLocal: '2026-12-16T08:00', obsT: -6.3 }, skill: null };
  const store = new Map();
  const site = new Function('stubs', `
    const BOT_API_BASE = 'https://bot.example';
    let currentLocation = { lat: ${BUDY.lat}, lon: ${BUDY.lon} };
    let currentSourceId = 'smart';
    let ACTIVE_FORECAST_BY_MODEL = null;
    const renderAll = stubs.renderAll;
    const fetch = stubs.fetch;
    const localStorage = stubs.localStorage;
    ${app.slice(a0, b)}
    return { applyStationCorrection, applyStationSkill, fetchStationFromServer, stationWeight, rememberForecastOffset,
      get state() { return STATION_STATE; }, set state(v) { STATION_STATE = v; },
      set byModel(v) { ACTIVE_FORECAST_BY_MODEL = v; },
      moveTo(lat, lon) { currentLocation = { lat, lon }; } };
  `)({
    renderAll: () => { renders++; },
    fetch: async () => new Response(JSON.stringify(answer)),
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) }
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
  site.moveTo(BUDY.lat, BUDY.lon);

  // The report's hour on the place's own clock: a place at UTC+3 reads the
  // 06Z report as 09:00 even if the station's clock says 08:00.
  site.rememberForecastOffset(BUDY.lat, BUDY.lon, 10800);
  await site.fetchStationFromServer(BUDY.lat, BUDY.lon);
  assert(site.state.obsLocal === '2026-12-16T09:00', 'site: the report hour is read on the place\'s clock', site.state.obsLocal);
  site.rememberForecastOffset(BUDY.lat, BUDY.lon, 7200);
  assert(JSON.parse(store.get('meteo-forecast-utc-offset')).sec === 7200, 'site: the clock is kept in localStorage');

  // Skill: the site and the bot give the same hours for the same members.
  const M = mod.WEATHER_MODELS;
  const SRC = { ecmwf_ifs025: 'ecmwf', ecmwf_aifs025_single: 'aifs', gfs_seamless: 'gfs', icon_seamless: 'icon',
    gem_seamless: 'gem', jma_seamless: 'jma', meteofrance_seamless: 'mf', ukmo_seamless: 'ukmo' };
  const memberT = (k, d, h) => curve(d, h) + (k - 3) * 0.8 + ((h * 7 + k * 3) % 5) * 0.3;
  const skillModels = Object.fromEntries(M.map((m, k) => [m, { bias: (k - 3) * 0.4, w: 0.2 + 0.1 * k }]));
  const byModel = {};
  M.forEach((m, k) => {
    byModel[SRC[m]] = [16, 17].map(d => ({ date: `${d}.12.2026`, hourly: Array.from({ length: 24 }, (_, h) => ({ h, t: Math.round(memberT(k, d, h)) })) }));
  });
  site.byModel = byModel;
  answer = { ok: true, factor: 0.6, correction: null, skill: { n: 200, days: 30, models: Object.fromEntries(M.map(m => [SRC[m], skillModels[m]])) } };
  renders = 0;
  await site.fetchStationFromServer(BUDY.lat, BUDY.lon);
  assert(site.state && site.state.skill && site.state.factor === 0.6 && site.state.delta === null && renders === 1, 'site: a skill without a correction is stored');
  const sDays = site.applyStationSkill(mkDays());
  const time2 = [], t2 = [], mt = Object.fromEntries(M.map(m => [m, []]));
  for (const d of [16, 17]) for (let h = 0; h < 24; h++) {
    time2.push(`2026-12-${d}T${String(h).padStart(2, '0')}:00`);
    t2.push(Math.round(curve(d, h)));
    M.forEach((m, k) => mt[m].push(Math.round(memberT(k, d, h))));
  }
  const fcB = { utcOffsetSec: 7200, hourly: { time: time2, temperature_2m: t2.slice() }, daily: { time: ['2026-12-16', '2026-12-17'] } };
  Object.defineProperty(fcB, 'memberTemps', { value: mt, enumerable: false });
  mod.applyStationSkill(fcB, { n: 200, models: skillModels }, 0.6, '34300');
  let skGap = 0, skMoved = 0;
  for (let i = 0; i < 48; i++) {
    const hr = sDays[Math.floor(i / 24)].hourly[i % 24];
    skGap = Math.max(skGap, Math.abs(hr.t - fcB.hourly.temperature_2m[i]));
    if (hr.t !== mkDays()[Math.floor(i / 24)].hourly[i % 24].t) skMoved++;
  }
  assert(skMoved > 10 && skGap <= 0.5 + 1e-9, 'site skill = bot skill hour by hour (whole degrees on the site)', `moved ${skMoved}, max gap ${skGap.toFixed(2)}`);
  const raw2 = mkDays();
  assert(sDays.every((d, i) => d.max === raw2[i].max + (Math.max(...d.hourly.map(x => x.t)) - Math.max(...raw2[i].hourly.map(x => x.t)))), 'site skill: day max moves with the hourly max');
  site.byModel = { ecmwf: byModel.ecmwf, gfs: byModel.gfs };
  assert(JSON.stringify(site.applyStationSkill(mkDays())) === JSON.stringify(mkDays()), 'site skill: fewer than 4 members change nothing');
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

const data = await mod.findStationData(BUDY.lat, BUDY.lon);
if (!data) {
  console.log('WARN  no fresh station report or no network: the live part is skipped');
} else {
  const ageH = (Date.now() - data.obs.ms) / 3600000;
  console.log(`station: ${data.station.id} ${data.station.distKm.toFixed(1)} km, ${new Date(data.obs.ms).toISOString()} t=${data.obs.t} (${ageH.toFixed(1)} h ago), clock UTC${data.members.offsetSec >= 0 ? '+' : ''}${data.members.offsetSec / 3600}`);
  assert(data.station.id === '34300' && ageH >= 0 && ageH <= 6, 'live: Budy uses 34300, the newest report is at most 6 h old');
  assert(data.members.offsetSec === 7200, 'live: the members come on the station\'s clock (UTC+2 in winter)');

  const t0 = Date.now();
  const skill = await mod.getStationSkill(env, data.station);
  console.log(`skill 34300 (${((Date.now() - t0) / 1000).toFixed(1)} s): ${skill ? `${skill.n} reports, ` + Object.entries(skill.models).map(([m, v]) => `${m.split('_')[0]} ${v.bias >= 0 ? '+' : ''}${v.bias}/${v.w}`).join(' ') : 'none'}`);
  assert(skill && skill.n >= 100 && Object.keys(skill.models).length >= 6, 'live skill: 34300 has 30 days of reports and at least 6 members');
  const stored = JSON.parse(kv.get('stskill:34300') || 'null');
  assert(stored && typeof stored.at === 'number' && stored.n === skill.n, 'live skill: kept in KV under stskill:34300');
  const t1 = Date.now();
  await mod.getStationSkill(env, data.station);
  assert(Date.now() - t1 < 50, 'live skill: the second ask comes from memory');

  const st = await call(`/api/station?lat=${BUDY.lat}&lon=${BUDY.lon}`);
  const c = st.body.correction;
  console.log(`/api/station Budy: station ${JSON.stringify(st.body.station)} ${st.body.distKm} km, correction ${JSON.stringify(c)}`);
  assert(st.status === 200 && st.body.ok && st.body.station.id === '34300' && st.body.factor === 1, 'api/station Budy: 200, station 34300, full factor');
  assert(c && /^\d{4}-\d{2}-\d{2}T\d{2}:00$/.test(c.obsLocal) && c.obsLocal === mod.stationLocalIso(Date.parse(c.obsTime), 7200) && near(c.delta, c.raw, 0.011),
    'api/station Budy: correction with the station\'s own hour');
  assert(c && near(c.obsT - c.fcT, c.raw, 0.06), 'api/station: raw = report - Smart at the station');
  const sk = st.body.skill;
  assert(sk && sk.days === 30 && sk.models.ecmwf && sk.models.ukmo && typeof sk.models.gfs.bias === 'number' && sk.models.gfs.w > 0,
    'api/station: skill keyed by the site\'s source ids', sk && Object.keys(sk.models).join(','));
  assert(/34300/.test(st.body.credit), 'api/station: credit names the station');

  const base = await mod.fetchWeatherBase(BUDY.lat, BUDY.lon, { source: 'smart' }, env);
  assert(base.memberTemps && Array.isArray(base.memberTemps.ecmwf_ifs025) && !Object.keys(base).includes('memberTemps'),
    'fetchWeatherBase smart: member temperatures kept, not enumerable');
  const withSkill = await mod.fetchWeatherBase(BUDY.lat, BUDY.lon, { source: 'smart' }, env);
  mod.applyStationSkill(withSkill, skill, 1, '34300');
  const corr = await mod.fetchWeather(BUDY.lat, BUDY.lon, { source: 'smart' }, env);
  assert(corr.stationSkill && corr.stationSkill.id === '34300', 'fetchWeather smart: the skill went in');
  const io = corr.hourly.time.indexOf(c ? c.obsLocal : '');
  if (io >= 0) {
    assert(near(corr.hourly.temperature_2m[io] - withSkill.hourly.temperature_2m[io], c.delta, 0.011), 'fetchWeather smart: report hour = skill + the delta',
      `${base.hourly.temperature_2m[io].toFixed(1)} -> skill ${withSkill.hourly.temperature_2m[io].toFixed(1)} -> ${corr.hourly.temperature_2m[io].toFixed(1)}`);
    if (io > 0) assert(near(corr.hourly.temperature_2m[io - 1], withSkill.hourly.temperature_2m[io - 1]), 'fetchWeather smart: the hour before the report has the skill only');
  } else {
    console.log('note: the report hour is yesterday, so it is not in the forecast hours');
  }
  const late = corr.hourly.time.length - 5;
  assert(near(corr.hourly.temperature_2m[late], withSkill.hourly.temperature_2m[late], 1e-9), 'fetchWeather smart: far hours carry the skill only');
  const avgBase = await mod.fetchWeatherBase(BUDY.lat, BUDY.lon, { source: 'avg' }, env);
  const avg = await mod.fetchWeather(BUDY.lat, BUDY.lon, { source: 'avg' }, env);
  assert(JSON.stringify(avg.hourly.temperature_2m) === JSON.stringify(avgBase.hourly.temperature_2m) && !avg.station && !avg.stationSkill, 'avg is not corrected');

  const w = await call(`/api/widget?lat=${BUDY.lat}&lon=${BUDY.lon}`);
  const ni = mod.findNowIdx(corr.hourly.time, corr.utcOffsetSec);
  console.log(`widget now: ${JSON.stringify(w.body.now)} station: ${JSON.stringify(w.body.station)} skill: ${JSON.stringify(w.body.skill)}`);
  assert(w.status === 200 && w.body.station && w.body.station.id === '34300' && w.body.skill && w.body.skill.id === '34300', 'api/widget Budy: station and skill fields present');
  assert(near(w.body.now.t, Math.round(corr.hourly.temperature_2m[ni] * 10) / 10, 0.051), 'api/widget now.t = corrected Smart');
  assert(/SYNOP 34300 via ogimet/.test(w.body.credit), 'api/widget credit names the station');

  const far = await call(`/api/station?lat=${SEA.lat}&lon=${SEA.lon}`);
  assert(far.status === 200 && far.body.station === null && far.body.correction === null && far.body.skill === null, 'api/station Atlantic: no station');
  const wf = await call(`/api/widget?lat=${SEA.lat}&lon=${SEA.lon}`);
  assert(wf.status === 200 && wf.body.station === null && wf.body.skill === null && wf.body.credit === 'Open-Meteo.com, CC BY 4.0', 'api/widget Atlantic: no station, plain credit');

  const ky = await call(`/api/station?lat=${KYIV.lat}&lon=${KYIV.lon}`);
  console.log(`/api/station Kyiv: station ${JSON.stringify(ky.body.station)} ${ky.body.distKm} km, delta ${ky.body.correction && ky.body.correction.delta}, skill n ${ky.body.skill && ky.body.skill.n}`);
  assert(ky.status === 200 && ky.body.station && ky.body.correction, 'api/station Kyiv: a station of its own and a correction');
}
const bad = await call('/api/station?lat=abc&lon=36');
assert(bad.status === 400 && bad.body.error === 'invalid_coords', 'api/station: bad coordinates -> 400');

console.log(failed ? `\n${failed} FAILED` : '\nALL PASS');
process.exit(failed ? 1 : 0);
