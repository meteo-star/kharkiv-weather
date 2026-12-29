// Test of the type of precipitation (v1.75.0), rain or snow: the real code of
// bot/src/index.js and app.js on the case that started it (Budy, 29.12.2026,
// rain at +2 shown as snow) and on frost, freezing rain, storms and traces;
// the bot and the site must give the same codes. No network.
//
//   node scripts/test-precip-type.mjs
process.env.TZ = 'UTC';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (...p) => readFileSync(join(ROOT, ...p), 'utf8').replace(/\r\n/g, '\n');
const bot = read('bot', 'src', 'index.js'), app = read('app.js');
let failed = 0;
const assert = (cond, name, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`);
  if (!cond) failed++;
};
const between = (src, from, to) => {
  const a = src.indexOf(from), b = src.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error(`block not found: ${from} ... ${to}`);
  return src.slice(a, b);
};

const url = (f) => JSON.stringify(pathToFileURL(join(ROOT, 'bot', 'src', f)).href);
const tmp = join(tmpdir(), `meteo-ptype-test-${process.pid}.mjs`);
writeFileSync(tmp, bot
  .replace(/import\s*\{\s*WorkerEntrypoint\s*\}\s*from\s*['"]cloudflare:workers['"];?/, 'class WorkerEntrypoint {}')
  .replace(/from\s*['"]\.\/i18n\.js['"]/, `from ${url('i18n.js')}`)
  .replace(/from\s*['"]\.\/stations\.js['"]/, `from ${url('stations.js')}`)
  + '\nexport { WEATHER_MODELS, fetchWeatherBase, precipTypeInputs, applyPrecipType, precipDominantCode, wetBulbC };\n');
let w;
try { w = await import(pathToFileURL(tmp).href); } finally { unlinkSync(tmp); }

const site = new Function(`
  let ACCURACY_STATE = { stats: {}, sampleSize: 0 };
  const uvLabelFromValue = () => 'ok';
  const getEffectiveBiasForSource = () => null;
  ${between(app, '// WMO weather_code → строковый ключ нашей иконки', '// Condition «прямо сейчас»')}
  ${between(app, 'function downgradeWetHourlyConditions', '// hour-based condition')}
  ${between(app, '// WMO weather_code → русский condLabel', '// UV-значение')}
  ${between(app, 'const WEIGHT_MIN_SAMPLES = 3;', 'function computeEnsembleWeights')}
  ${between(app, 'function precipScoreOf', '// Качество: 0 (отлично)')}
  ${between(app, 'const SMART_ALPHA', '// Состояние accuracy')}
  ${between(app, 'function computeAverageForecast', '// === Error banner')}
  ${between(app, 'function classifyPrecip', '// Берёт wc + температуру')}
  return { computeSmartForecast, computeAverageForecast, applyPrecipType, classifyPrecip };
`)();

// ============ 1. The shared part is the same text ============
const shared = (src) => between(src, 'const SNOW_SHARE_AT_0', 'function precipKindCode') + between(src, 'function precipKindCode', '\n}\n');
assert(shared(bot) === shared(app), 'the rule in app.js is the same text as in the bot');

// ============ 2. Members -> bot and site ============
const M = w.WEATHER_MODELS;
// members: { model: { t, td, p, s, c } }, one hour repeated over the day.
function botRun(members, t, { hours = 24, dailyCodes = null } = {}) {
  const time = Array.from({ length: hours }, (_, i) => `2026-12-29T${String(i).padStart(2, '0')}:00`);
  const h = { time }, d = { time: ['2026-12-29'] };
  for (const m of M) {
    const x = members[m]; if (!x) continue;
    const all = (v) => time.map(() => v);
    h[`temperature_2m_${m}`] = all(x.t); h[`dew_point_2m_${m}`] = all(x.td);
    h[`precipitation_${m}`] = all(x.p); h[`snowfall_${m}`] = all(x.s); h[`weather_code_${m}`] = all(x.c);
    d[`weather_code_${m}`] = [dailyCodes ? dailyCodes[m] : x.c];
  }
  const ps = M.map(m => members[m]?.p).filter(v => v != null).sort((a, b) => a - b);
  const top = (o) => Math.max(...M.map(m => o[`weather_code_${m}`]?.[0]).filter(v => v != null));
  const fc = {
    hourly: { time, temperature_2m: time.map(() => t), precipitation: time.map(() => ps[Math.ceil(ps.length / 2) - 1]), weather_code: time.map(() => top(h)) },
    daily: { time: d.time, weather_code: [top(d)] }
  };
  Object.defineProperty(fc, 'precipType', { value: w.precipTypeInputs(h, d, M), enumerable: false });
  return w.applyPrecipType(fc);
}
function siteDays(members, over = {}) {
  return M.filter(m => members[m]).map(m => {
    const x = members[m];
    return [{
      id: 0, name: 'x', dayName: 'x', date: '29.12.2026', condition: 'snow', condLabel: 'Снег', condDescKey: 'condDesc.snow', condDesc: '',
      max: x.t, min: x.t, precip: 50, precipSum: 5, wind: 3, windDir: 'N', windGust: 5, humidity: 90, pressure: 750, pressureTrend: 'stable',
      dewPoint: 1, uv: 0, ...over,
      hourly: Array.from({ length: 24 }, (_, h) => ({
        h, t: Math.round(x.t), tx: x.t, dep: x.t - x.td, ty: { p: x.p, s: x.s }, p: 50, pmm: Math.round(x.p * 10) / 10,
        w: 3, c: 'snow', feels: 0, cl: 100, pr: 750, hum: 90, dp: 1, wc: x.c, cape: 0, li: 5
      }))
    }];
  });
}

// Budy, 29.12.2026 09:00, the eight members as Open-Meteo gave them.
const BUDY = {
  ecmwf_ifs025:         { t: 1.0, td: 0.8, p: 0.17, s: 0.05, c: 71 },
  ecmwf_aifs025_single: { t: 1.4, td: 1.1, p: 0.12, s: 0.01, c: 85 },
  gfs_seamless:         { t: 3.0, td: 2.9, p: 0.5, s: 0, c: 53 },
  icon_seamless:        { t: 1.6, td: 1.3, p: 0.4, s: 0, c: 61 },
  gem_seamless:         { t: 3.3, td: 3.1, p: 0.5, s: 0, c: 53 },
  jma_seamless:         { t: 1.1, td: 0.6, p: 0.2, s: 0, c: 51 },
  meteofrance_seamless: { t: 0.4, td: 0.1, p: 0.4, s: 0.28, c: 73 },
  ukmo_seamless:        { t: 2.7, td: 2.4, p: 0.4, s: 0, c: 51 }
};
const b1 = botRun(BUDY, 2.3);
assert(b1.hourly.weather_code[9] === 61, 'Budy 29.12 at +2.3: rain (61), the max over the members was 85', `${b1.hourly.weather_code[9]}`);
assert(b1.daily.weather_code[0] === 61, 'Budy 29.12: the day is rain too', `${b1.daily.weather_code[0]}`);
const s1 = site.computeSmartForecast(siteDays(BUDY), M)[0];
const a1 = site.computeAverageForecast(siteDays(BUDY))[0];
assert(s1.hourly[9].wc === 61 && s1.hourly[9].c === 'rain', 'site, Smart: the same hour is rain', `${s1.hourly[9].wc} ${s1.hourly[9].c}`);
assert(a1.hourly[9].wc === 61 && a1.hourly[9].c === 'rain', 'site, average: rain', `${a1.hourly[9].wc} ${a1.hourly[9].c}`);
assert(s1.condition === 'rain' && s1.condLabel === 'Дождь' && s1.condDescKey === 'condDesc.rain', 'site: the day icon, label and description say rain', `${s1.condition} ${s1.condLabel}`);
assert(b1.hourly.weather_code.length === 24 && !JSON.stringify(b1).includes('precipType'), 'bot: the inputs stay out of JSON');

// ============ 3. The temperature decides again after a correction ============
b1.hourly.temperature_2m = b1.hourly.temperature_2m.map(() => -1.5);
assert(w.applyPrecipType(b1).hourly.weather_code[9] === 85, 'bot: the same members at -1.5 after a correction: snow', `${b1.hourly.weather_code[9]}`);
s1.hourly.forEach(h => { h.tx = -1.5; });
site.applyPrecipType([s1]);
assert(s1.hourly[9].wc === 85 && s1.hourly[9].c === 'snow' && s1.condition === 'snow', 'site: the same', `${s1.hourly[9].wc} ${s1.condition}`);
s1.hourly.forEach(h => { h.tx = 2.3; });
site.applyPrecipType([s1]);
assert(s1.hourly[9].wc === 61 && s1.condition === 'rain', 'site: and back to rain at +2.3');

// ============ 4. Frost, freezing rain, storms, traces, dry ============
const all = (x) => Object.fromEntries(M.map(m => [m, { ...x }]));
const code = (members, t) => botRun(members, t).hourly.weather_code[0];
assert(code(all({ t: -4, td: -5, p: 0.5, s: 0.35, c: 73 }), -4) === 73, 'frost, all snow: 73 as it was');
assert(code(all({ t: 8, td: 6, p: 1, s: 0, c: 61 }), 8) === 61, 'warm, all rain: 61 as it was');
assert(code(all({ t: -1, td: -1.5, p: 0.5, s: 0, c: 66 }), -1) === 66, 'freezing rain in frost stays 66');
assert(code(all({ t: 0.5, td: 0, p: 1, s: 0.7, c: 73 }), 0.5) === 73, 'wet snow at +0.5, all members snow: snow');
const storm = { ...all({ t: 20, td: 15, p: 2, s: 0, c: 61 }), gfs_seamless: { t: 20, td: 15, p: 5, s: 0, c: 95 } };
assert(code(storm, 20) === 95, 'a thunderstorm code is not touched');
const trace = { ...all({ t: 4, td: 3, p: 0, s: 0, c: 3 }), jma_seamless: { t: 0, td: -1, p: 0.03, s: 0.02, c: 71 } };
assert(code(trace, 4) === 3, 'one member with a trace of snow at +4: cloudy, not rain and not snow');
assert(code(all({ t: 2, td: -3, p: 0, s: 0, c: 3 }), 2) === 3 && code(all({ t: 2, td: 1, p: 0, s: 0, c: 45 }), 2) === 45, 'dry and fog codes are not touched');
const noSnowfall = botRun(all({ t: -3, td: -4, p: 0.4, s: null, c: 73 }), -3).hourly.weather_code[0];
assert(noSnowfall === 73, 'members without snowfall: their code counts', `${noSnowfall}`);
assert(Math.abs(w.wetBulbC(20, 10.73) - 13.7) < 0.1, 'wet bulb: 20 C at 50 % is 13.7 C (Stull 2011)', w.wetBulbC(20, 10.73).toFixed(2));

// Saturday 02.01.2027: only GEM and a trace of GFS had snow, 2..6 degrees.
const SAT = { ecmwf_ifs025: 53, ecmwf_aifs025_single: 53, gfs_seamless: 71, icon_seamless: 61, gem_seamless: 73, jma_seamless: 55, ukmo_seamless: 61 };
const warmRain = Object.fromEntries(Object.keys(SAT).map(m => [m, { t: 4, td: 3, p: 0.4, s: m === 'gem_seamless' ? 0.16 : 0, c: m === 'gem_seamless' ? 73 : 61 }]));
assert(botRun(warmRain, 4, { dailyCodes: SAT }).daily.weather_code[0] === 61, 'a day at +4 with one snowy member: rain');

// ============ 5. Several hours, one code (the widget's today) ============
const dom = w.precipDominantCode;
assert(dom([{ code: 61, mm: 0.4 }, { code: 61, mm: 0.3 }, { code: 71, mm: 0.1 }]) === 61, 'today: more rain than snow is rain');
assert(dom([{ code: 61, mm: 0.1 }, { code: 73, mm: 1 }, { code: 3, mm: 0 }]) === 73, 'today: more snow than rain is snow');
assert(dom([{ code: 61, mm: 5 }, { code: 95, mm: 1 }]) === 95 && dom([{ code: 3, mm: 0 }, { code: 1, mm: 0 }]) === 3 && dom([{ code: null, mm: 0 }]) === null,
  'today: a storm first, dry hours by the highest code, no codes null');

// ============ 6. The nowcast plate on the site ============
const cp = site.classifyPrecip;
assert(cp(61, 1.8) === 'rain' && cp(51, 0.5) === 'drizzle', 'plate: rain at +1.8 is rain, not sleet');
assert(cp(71, 1) === 'sleet' && cp(71, -3) === 'snow' && cp(66, -1) === 'freezing' && cp(95, 1) === 'storm', 'plate: melting snow is sleet, snow in frost is snow');
assert(cp(3, -2) === 'snow' && cp(3, 0.5) === 'sleet' && cp(3, 8) === 'rain' && cp(null, null) === 'rain', 'plate: no code, the temperature decides');

// ============ 7. The bot and the site on random members ============
let seed = 7, same = 0, kinds = { rain: 0, snow: 0 }, N = 1500;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
for (let k = 0; k < N; k++) {
  const base = rnd() * 8 - 3;
  const members = Object.fromEntries(M.map(m => {
    const t = base + rnd() * 2 - 1, p = 0.1 + rnd();
    const snowy = rnd() < 0.5 - base / 6;
    return [m, { t, td: t - rnd() * 3, p, s: snowy ? p * 0.7 * rnd() : 0, c: snowy ? pick([71, 73, 85]) : pick([51, 53, 61, 63, 80, 66]) }];
  }));
  const avg = site.computeAverageForecast(siteDays(members))[0].hourly[5];
  const fromBot = botRun(members, avg.tx).hourly.weather_code[5];
  if (fromBot === avg.wc) same++; else if (N - same < 5) console.log('  differs', fromBot, avg.wc, avg.tx);
  kinds[(avg.wc >= 71 && avg.wc <= 77) || avg.wc >= 85 ? 'snow' : 'rain']++;
}
assert(same >= N - 3, 'random members: the bot and the site give the same code', `${same} of ${N}, rain ${kinds.rain}, snow ${kinds.snow}`);

console.log(failed ? `\n${failed} FAILED` : '\nALL PASS');
process.exit(failed ? 1 : 0);
