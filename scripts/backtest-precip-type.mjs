// Backtest of the precipitation type (rain or snow) in Smart: which rule
// agrees best with the present weather that SYNOP stations report?
//
// Until v1.74.2 the type came from the max weather_code over the 8 members,
// and every snow code (71-77, 85-86) is above every rain code (51-67), so one
// member with a trace of snow turned rain at +2 into snow (Budy, 29.12.2026).
//
// For each station: reports (ogimet) with a present-weather group 7wwW1W2 of
// rain or snow, and the 8 members there from the Open-Meteo previous-runs API,
// the freshest run and the run of the day before. Only the hours in which
// Smart shows precipitation (median >= 0.1 mm) count. T is the Smart
// temperature the way the bot makes it: members less half of their 30-day
// bias at the station; "+shift" adds the station shift of 3 h before.
//
//   BT_CACHE=<dir> node scripts/backtest-precip-type.mjs [wmo ...]
// 2 requests per station: ogimet one at a time, 5 s apart, Open-Meteo 3 at a time.
process.env.TZ = 'UTC';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MODELS = ['ecmwf_ifs025', 'ecmwf_aifs025_single', 'gfs_seamless', 'icon_seamless',
  'gem_seamless', 'jma_seamless', 'meteofrance_seamless', 'ukmo_seamless'];
const START = process.env.BT_START || '2026-10-01';
const END = process.env.BT_END || new Date(Date.now() - 86400000).toISOString().slice(0, 10);
const ids = process.argv.slice(2).length ? process.argv.slice(2)
  : ['34300', '33345', '33393', '12375', '26850', '26730', '26422', '26038', '02974', '11518',
    '10870', '12843', '27612', '01384', '71624', '47412'];

const { SYNOP_STATIONS } = await import(pathToFileURL(join(ROOT, 'bot', 'src', 'stations.js')).href);
const where = new Map(SYNOP_STATIONS.split(',').map(s => { const [id, a, b] = s.split(':'); return [id, { lat: a / 1000, lon: b / 1000 }]; }));
const CACHE = process.env.BT_CACHE || null;
if (CACHE && !existsSync(CACHE)) mkdirSync(CACHE, { recursive: true });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function cached(name, url) {
  const f = CACHE ? join(CACHE, name) : null;
  if (f && existsSync(f)) return readFileSync(f, 'utf8');
  const r = await fetch(url);
  const t = await r.text();
  if (!r.ok) throw new Error(`HTTP ${r.status} ${t.slice(0, 200)}`);
  if (f) writeFileSync(f, t);
  return t;
}

// Present weather -> 'rain' | 'snow' | 'mixed' | null. iX 1 and 4 use WMO
// code table 4677, iX 7 (automatic stations) table 4680.
function kindOf(iX, ww) {
  if (iX === 1 || iX === 4) {
    if ((ww >= 50 && ww <= 67) || (ww >= 80 && ww <= 82)) return 'rain';
    if (ww === 68 || ww === 69 || ww === 83 || ww === 84) return 'mixed';
    if ((ww >= 70 && ww <= 75) || ww === 77 || ww === 85 || ww === 86) return 'snow';
  } else if (iX === 7) {
    if ((ww >= 50 && ww <= 66) || (ww >= 80 && ww <= 84)) return 'rain';
    if (ww === 67 || ww === 68) return 'mixed';
    if ((ww >= 70 && ww <= 77) || (ww >= 85 && ww <= 87)) return 'snow';
  }
  return null;
}
function reports(text, id) {
  const out = new Map(); // ms -> { t, kind }
  for (const line of text.split('\n')) {
    const p = line.trim().split(',');
    if (p.length < 7 || p[0] !== id) continue;
    const toks = p.slice(6).join(',').replace(/=+\s*$/, '').split(/\s+/);
    const a = toks.indexOf('AAXX');
    if (a < 0 || toks[a + 2] !== id) continue;
    const raw = Date.UTC(+p[1], +p[2] - 1, +p[3], +p[4], +p[5]);
    const ms = Math.round(raw / 3600000) * 3600000;
    if (Math.abs(raw - ms) > 20 * 60000) continue;
    const iX = Number(toks[a + 3]?.[1]);
    let t = null, kind = null;
    for (let i = a + 5; i < toks.length; i++) {
      const g = toks[i];
      if (g === '333' || g === 'NIL') break;
      if (t == null && /^1[01]\d{3}$/.test(g)) t = (g[1] === '1' ? -1 : 1) * Number(g.slice(2)) / 10;
      else if (t != null && /^7\d\d..$/.test(g)) { kind = kindOf(iX, Number(g.slice(1, 3))); break; }
    }
    if (t != null) out.set(ms, { t, kind });
  }
  return out;
}

const mean = (xs) => xs.reduce((s, v) => s + v, 0) / xs.length;
const median = (xs) => { const s = xs.slice().sort((a, b) => a - b); return s[Math.ceil(s.length / 2) - 1]; };
const isSnow = (c) => (c >= 71 && c <= 77) || (c >= 85 && c <= 86);
const isWet = (c) => c >= 51 && c <= 99;
// Wet-bulb temperature (Stull 2011) from t and dew point.
function wetBulb(t, td) {
  const es = (x) => Math.exp(17.625 * x / (243.04 + x));
  const rh = Math.min(100, Math.max(5, 100 * es(td) / es(t)));
  return t * Math.atan(0.151977 * Math.sqrt(rh + 8.313659)) + Math.atan(t + rh) - Math.atan(rh - 1.676331)
    + 0.00391838 * rh ** 1.5 * Math.atan(0.023101 * rh) - 4.686035;
}

const known = ids.filter(id => where.has(id) || console.log(`${id}: not in the station list`));
const synopOf = new Map(), omOf = new Map();
async function loadSynop() {
  const d = (iso) => iso.replaceAll('-', '');
  for (const id of known) {
    const name = `${id}-${START}-${END}.txt`;
    const had = CACHE && existsSync(join(CACHE, name));
    try {
      synopOf.set(id, reports(await cached(name,
        `https://www.ogimet.com/cgi-bin/getsynop?block=${id}&begin=${d(START)}0000&end=${d(END)}2359`), id));
    } catch (e) { console.log(`${id}: ogimet ${e.message}`); }
    if (!had) await sleep(5000);
  }
}
const queue = known.slice();
async function loadModels() {
  for (let id = queue.shift(); id; id = queue.shift()) {
    const st = where.get(id);
    const vars = ['temperature_2m', 'dew_point_2m', 'precipitation', 'snowfall', 'weather_code'];
    const params = new URLSearchParams({
      latitude: String(st.lat), longitude: String(st.lon), timezone: 'GMT', start_date: START, end_date: END,
      hourly: vars.flatMap(v => [v, `${v}_previous_day1`]).join(','), models: MODELS.join(',')
    });
    try {
      omOf.set(id, JSON.parse(await cached(`${id}-${START}-${END}.json`, `https://previous-runs-api.open-meteo.com/v1/forecast?${params}`)));
    } catch (e) { console.log(`${id}: Open-Meteo ${e.message}`); }
  }
}
await Promise.all([loadSynop(), loadModels(), loadModels(), loadModels()]);

const rows = [];
for (const id of known) {
  const obs = synopOf.get(id), om = omOf.get(id);
  if (!obs || !om || !om.hourly) continue;
  const at = new Map(om.hourly.time.map((t, i) => [Date.parse(`${t}Z`), i]));
  const val = (v, m, i) => { const x = om.hourly[`${v}_${m}`]?.[i]; return typeof x === 'number' ? x : null; };
  const times = [...obs.keys()].sort((a, b) => a - b);
  const count = { rain: 0, snow: 0, mixed: 0 };
  for (const ms of times) if (obs.get(ms).kind) count[obs.get(ms).kind]++;
  console.log(`${id}: ${times.length} reports, rain ${count.rain}, snow ${count.snow}, mixed ${count.mixed}`);
  for (const [lead, suf] of [['fresh', ''], ['day1', '_previous_day1']]) {
    const biasOf = new Map(); // "m|day" -> half of the mean error over the 30 days before
    const halfBias = (m, ms) => {
      const day = Math.floor(ms / 86400000), key = `${m}|${day}`;
      if (biasOf.has(key)) return biasOf.get(key);
      let s = 0, n = 0;
      for (const q of times) {
        if (q >= day * 86400000 || q < (day - 30) * 86400000) continue;
        const j = at.get(q); const y = j == null ? null : val(`temperature_2m${suf}`, m, j);
        if (y != null) { s += y - obs.get(q).t; n++; }
      }
      const b = n >= 40 ? 0.5 * s / n : 0;
      biasOf.set(key, b);
      return b;
    };
    const smartT = (ms) => {
      const i = at.get(ms); if (i == null) return null;
      const xs = [];
      for (const m of MODELS) {
        const x = val(`temperature_2m${suf}`, m, i);
        if (x != null) xs.push(x - halfBias(m, ms));
      }
      return xs.length >= 5 ? mean(xs) : null;
    };
    for (const ms of times) {
      const o = obs.get(ms);
      if (!o.kind) continue;
      const i = at.get(ms); if (i == null) continue;
      const mem = MODELS.map(m => ({
        m, p: val(`precipitation${suf}`, m, i), s: val(`snowfall${suf}`, m, i),
        c: val(`weather_code${suf}`, m, i), t: val(`temperature_2m${suf}`, m, i), td: val(`dew_point_2m${suf}`, m, i)
      })).filter(x => x.p != null && x.c != null);
      if (mem.length < 5 || median(mem.map(x => x.p)) < 0.1) continue;
      const t = smartT(ms); if (t == null) continue;
      const prev = obs.get(ms - 3 * 3600000);
      const pt = prev ? smartT(ms - 3 * 3600000) : null;
      const shift = lead === 'fresh' && pt != null ? (prev.t - pt) * Math.exp(-0.25) : 0;
      const wet = mem.filter(x => isWet(x.c) && x.p > 0);
      const pSum = mem.reduce((a, x) => a + x.p, 0);
      const sSum = mem.reduce((a, x) => a + Math.min(x.p, (x.s || 0) / 0.7), 0);
      const dps = mem.filter(x => x.td != null && x.t != null).map(x => x.t - x.td);
      const T = t + shift;
      rows.push({
        id, lead, kind: o.kind, ot: o.t, T,
        tw: dps.length ? wetBulb(T, T - Math.max(0, mean(dps))) : T,
        max: Math.max(...mem.map(x => x.c)),
        fz: mem.some(x => x.p > 0 && [56, 57, 66, 67].includes(x.c)),
        vote: wet.length ? wet.filter(x => isSnow(x.c)).length / wet.length : 0,
        frac: pSum > 0 ? sSum / pSum : 0
      });
    }
  }
}

const RULES = {
  'max code (v1.74.2)': r => isSnow(r.max),
  // The rule in the bot and on the site since v1.75.0.
  'share >= 0.1+0.5*tw (v1.75.0)': r => r.frac >= 0.1 + 0.5 * r.tw && !(r.frac < 0.1 && r.fz),
  'vote >= 0.5': r => r.vote >= 0.5,
  'vote > 0.6': r => r.vote > 0.6,
  'snow share >= 0.3': r => r.frac >= 0.3,
  'snow share >= 0.4': r => r.frac >= 0.4,
  'snow share >= 0.5': r => r.frac >= 0.5,
  'snow share >= 0.6': r => r.frac >= 0.6
};
for (const x of [0, 0.5, 0.8, 1, 1.2, 1.5, 2]) RULES[`T <= ${x}`] = r => r.T <= x;
for (const x of [0, 0.3, 0.5, 0.8, 1, 1.3]) RULES[`wet bulb <= ${x}`] = r => r.tw <= x;
for (const c of [0.5, 0.8, 1]) for (const k of [0.3, 0.5, 0.8])
  RULES[`share - ${k}*(tw-${c}) >= 0.5`] = r => r.frac - k * (r.tw - c) >= 0.5;

const pct = (a, b) => b ? (100 * a / b).toFixed(1).padStart(5) : '  -  ';
function table(title, set) {
  const R = set.filter(r => r.kind === 'rain'), S = set.filter(r => r.kind === 'snow'), M = set.filter(r => r.kind === 'mixed');
  console.log(`\n${title}: rain ${R.length}, snow ${S.length}, mixed ${M.length}`);
  console.log('rule'.padEnd(34), 'right%', ' balanced%', ' rain shown as snow%', ' snow shown as rain%');
  const out = Object.entries(RULES).map(([name, f]) => {
    const fr = R.filter(f).length, ms = S.filter(r => !f(r)).length;
    return { name, ok: 1 - (fr + ms) / (R.length + S.length), bal: 1 - (fr / R.length + ms / S.length) / 2, fr, ms };
  });
  for (const o of [out[0], out[1], ...out.slice(2).sort((a, b) => b.bal - a.bal).slice(0, Number(process.env.BT_TOP) || 18)])
    console.log(o.name.padEnd(34), (100 * o.ok).toFixed(1).padStart(5), (100 * o.bal).toFixed(1).padStart(9), pct(o.fr, R.length).padStart(16), pct(o.ms, S.length).padStart(20));
}
for (const lead of ['fresh', 'day1']) {
  const L = rows.filter(r => r.lead === lead);
  table(`${lead}, all`, L);
  table(`${lead}, station -2..+4`, L.filter(r => r.ot >= -2 && r.ot <= 4));
  const warm = L.filter(r => r.kind === 'rain' && r.ot >= 2);
  const frost = L.filter(r => r.kind === 'rain' && r.ot < 0);
  for (const [name, f] of Object.entries(RULES).slice(0, 2))
    console.log(`${name}: rain at +2 and warmer shown as snow ${warm.filter(f).length} of ${warm.length}, rain below 0 shown as snow ${frost.filter(f).length} of ${frost.length}`);
}
if (CACHE) writeFileSync(join(CACHE, 'rows.json'), JSON.stringify(rows));
