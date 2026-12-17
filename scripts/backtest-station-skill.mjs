// Backtest of the station skill (v1.73.0) at stations around the world: does
// Smart get better when each member is debiased and weighted by its own
// error at the nearest SYNOP station over the past 30 days?
//
// For each station it loads the SYNOP reports of the last DAYS days (ogimet)
// and the 8 members at the station from the Open-Meteo previous-runs API in
// three ages: the freshest run (lead 0-12 h), the run of the day before
// (lead 24-48 h) and of two days before (lead 48-72 h). Then, walk-forward
// (each report only learns from reports at least a day older):
//   base:  plain mean of the 8 members (or the accuracy cell's Smart for
//          34300 when a cell file is given);
//   S2:    member m minus its mean error b_m over the past 30 days, weights
//          1 / (MSE_m + 0.25), MSE_m the mean squared error around b_m;
//          learned from the run of the day before, the way the bot does it.
// It also checks the hour 3 h after a report with the station shift on top
// (shift = error of the last report, weight exp(-(3/6)^2)).
//
//   node scripts/backtest-station-skill.mjs [acc-cell.json for 34300] [wmo ...]
// 2 requests per station, 3 s apart.
process.env.TZ = 'UTC';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MODELS = ['ecmwf_ifs025', 'ecmwf_aifs025_single', 'gfs_seamless', 'icon_seamless',
  'gem_seamless', 'jma_seamless', 'meteofrance_seamless', 'ukmo_seamless'];
const DAYS = 50, LEARN_D = 30, MIN_REPORTS = 40, MIN_PER_MEMBER = 20;
const W3 = Math.exp(-0.25);

const args = process.argv.slice(2);
const cellPath = args[0] && args[0].endsWith('.json') ? args.shift() : null;
const ids = args.length ? args : ['34300', '33345', '12375', '10385', '06240', '16239', '72509', '47662', '94767'];

const { SYNOP_STATIONS } = await import(pathToFileURL(join(ROOT, 'bot', 'src', 'stations.js')).href);
const where = new Map(SYNOP_STATIONS.split(',').map(s => { const [id, a, b] = s.split(':'); return [id, { lat: a / 1000, lon: b / 1000 }]; }));

let cellCfg = null;
if (cellPath) {
  const src = readFileSync(join(ROOT, 'bot', 'src', 'index.js'), 'utf8')
    .replace(/import\s*\{\s*WorkerEntrypoint\s*\}\s*from\s*['"]cloudflare:workers['"];?/, 'class WorkerEntrypoint {}')
    .replace(/from\s*['"]\.\/i18n\.js['"]/, `from ${JSON.stringify(pathToFileURL(join(ROOT, 'bot', 'src', 'i18n.js')).href)}`)
    .replace(/from\s*['"]\.\/stations\.js['"]/, `from ${JSON.stringify(pathToFileURL(join(ROOT, 'bot', 'src', 'stations.js')).href)}`)
    + '\nexport { getSmartConfig };\n';
  const tmp = join(tmpdir(), `meteo-skill-bt-${process.pid}.mjs`);
  writeFileSync(tmp, src);
  let mod;
  try { mod = await import(pathToFileURL(tmp).href); } finally { unlinkSync(tmp); }
  const cell = JSON.parse(readFileSync(cellPath, 'utf8'));
  cellCfg = await mod.getSmartConfig({ STATS: { async get() { return cell; } } }, 49.9, 36.0);
}

const mean = (xs) => xs.length ? xs.reduce((s, v) => s + v, 0) / xs.length : NaN;
const mae = (xs) => mean(xs.map(Math.abs));
const f2 = (v) => Number.isFinite(v) ? (v >= 0 ? '+' : '') + v.toFixed(2) : '  -  ';
const day = (d) => d.toISOString().slice(0, 10);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const end = day(new Date());
const start = day(new Date(Date.now() - DAYS * 86400000));
const stamp = (iso, hhmm) => iso.replaceAll('-', '') + hhmm;
const plusH = (iso, k) => new Date(Date.parse(`${iso}Z`) + k * 3600000).toISOString().slice(0, 16);

const CACHE = process.env.BT_CACHE || null;
const { existsSync, mkdirSync } = await import('node:fs');
if (CACHE && !existsSync(CACHE)) mkdirSync(CACHE, { recursive: true });
async function cached(name, url, json) {
  const f = CACHE ? join(CACHE, name) : null;
  if (f && existsSync(f)) { const t = readFileSync(f, 'utf8'); return json ? JSON.parse(t) : t; }
  const r = await fetch(url); const t = await r.text();
  if (f && r.ok) writeFileSync(f, t);
  await sleep(3000);
  return json ? JSON.parse(t) : t;
}
// Variants of the skill: how far back it looks, how much of the bias it takes,
// whether the weights come from the station.
const VARIANTS = {
  'S2 30d':               { d: 30, k: 1, half: 0, weights: true },
  'S2 30d half-bias':     { d: 30, k: 0.5, half: 0, weights: true },
  'S2 14d':               { d: 14, k: 1, half: 0, weights: true },
  'S2 decay 7d':          { d: 30, k: 1, half: 7, weights: true },
  'S2 decay 7d half-bias':{ d: 30, k: 0.5, half: 7, weights: true },
  'weights only 30d':     { d: 30, k: 0, half: 0, weights: true },
  'bias only 30d':        { d: 30, k: 1, half: 0, weights: false },
  'bias only 30d half':   { d: 30, k: 0.5, half: 0, weights: false }
};
const totals = [];
for (const id of ids) {
  const st = where.get(id);
  if (!st) { console.log(`${id}: not in the station list`); continue; }
  const text = await cached(`${id}-${start}-synop.txt`, `https://www.ogimet.com/cgi-bin/getsynop?block=${id}&begin=${stamp(start, '0000')}&end=${stamp(end, '2359')}`, false);
  const obs = new Map();
  for (const line of text.split('\n')) {
    const p = line.trim().split(',');
    if (p.length < 7 || p[0] !== id) continue;
    const toks = p.slice(6).join(',').replace(/=+\s*$/, '').split(/\s+/);
    const a = toks.indexOf('AAXX');
    if (a < 0 || toks[a + 2] !== id) continue;
    for (let i = a + 5; i < toks.length; i++) {
      const g = toks[i];
      if (g === '333' || g === 'NIL') break;
      if (/^1[01]\d{3}$/.test(g)) {
        // The nearest whole hour within 20 minutes (the US reports at hh:51).
        const raw = Date.UTC(+p[1], +p[2] - 1, +p[3], +p[4], +p[5]);
        const hr = Math.round(raw / 3600000) * 3600000;
        if (Math.abs(raw - hr) <= 20 * 60000) obs.set(new Date(hr).toISOString().slice(0, 16), (g[1] === '1' ? -1 : 1) * Number(g.slice(2)) / 10);
        break;
      }
    }
  }
  const params = new URLSearchParams({
    latitude: String(st.lat), longitude: String(st.lon),
    hourly: 'temperature_2m,temperature_2m_previous_day1,temperature_2m_previous_day2',
    models: MODELS.join(','), timezone: 'GMT', start_date: start, end_date: end
  });
  const om = await cached(`${id}-${start}-om.json`, `https://previous-runs-api.open-meteo.com/v1/forecast?${params}`, true);
  if (!om.hourly) { console.log(`${id}: Open-Meteo ${om.reason || 'no data'}`); continue; }
  const idx = new Map(om.hourly.time.map((t, i) => [t, i]));
  const mem = (v, m, t) => { const i = idx.get(t); const x = i == null ? null : om.hourly[`${v}_${m}`]?.[i]; return typeof x === 'number' ? x : null; };
  const cfg = id === '34300' ? cellCfg : null;
  const base = (v, t) => {
    let s = 0, w = 0, n = 0;
    for (const m of MODELS) {
      const x = mem(v, m, t); if (x == null) continue;
      const pm = cfg ? cfg.perModel[m] : null;
      const wt = pm ? pm.tempW : 1;
      s += (x - (pm ? pm.biasMid : 0)) * wt; w += wt; n++;
    }
    return n >= 6 && w > 0 ? s / w : null;
  };
  const times = [...obs.keys()].filter(t => idx.has(t)).sort();
  // Errors of the run of the day before: what the skill learns from.
  const learnErr = new Map(times.map(t => [t, Object.fromEntries(MODELS.map(m => { const x = mem('temperature_2m_previous_day1', m, t); return [m, x == null ? null : x - obs.get(t)]; }))]));
  const skillAt = (t, V = VARIANTS['S2 30d']) => {
    const t0 = Date.parse(`${t}Z`);
    const past = times.filter(x => { const d = Date.parse(`${x}Z`); return d <= t0 - 86400000 && d > t0 - (V.d + 1) * 86400000; });
    if (past.length < Math.min(MIN_REPORTS, V.d * 3)) return null;
    const age = past.map(x => (t0 - Date.parse(`${x}Z`)) / 86400000);
    const out = {};
    for (const m of MODELS) {
      let sw = 0, se = 0, n = 0;
      const es = [];
      past.forEach((x, i) => { const e = learnErr.get(x)[m]; if (e == null) return; const w = V.half ? 0.5 ** (age[i] / V.half) : 1; sw += w; se += w * e; n++; es.push([e, w]); });
      if (n < Math.min(MIN_PER_MEMBER, V.d * 2)) continue;
      const b = se / sw;
      const mse = es.reduce((a, [e, w]) => a + w * (e - b) ** 2, 0) / sw;
      out[m] = { b: b * V.k, w: V.weights ? 1 / (mse + 0.25) : 1 };
    }
    return Object.keys(out).length >= 6 ? out : null;
  };
  const s2 = (v, t, sk) => {
    let s = 0, w = 0;
    for (const m of MODELS) { const x = mem(v, m, t); const k = sk[m]; if (x == null || !k) continue; s += (x - k.b) * k.w; w += k.w; }
    return w > 0 ? s / w : null;
  };
  const vres = {};
  for (const [name, V] of Object.entries(VARIANTS)) {
    vres[name] = {};
    for (const [v, label] of [['temperature_2m', 'fresh'], ['temperature_2m_previous_day1', 'day1'], ['temperature_2m_previous_day2', 'day2']]) {
      const errs = [];
      for (const t of times.filter(t => Date.parse(`${t}Z`) >= Date.parse(`${start}T00:00Z`) + 31 * 86400000)) {
        const sk = skillAt(t, V); const b = base(v, t); const s = sk ? s2(v, t, sk) : null;
        if (b != null && s != null) errs.push([b - obs.get(t), s - obs.get(t)]);
      }
      vres[name][label] = { base: mae(errs.map(e => e[0])), s: mae(errs.map(e => e[1])) };
    }
  }
  const tested = times.filter(t => Date.parse(`${t}Z`) >= Date.parse(`${start}T00:00Z`) + (LEARN_D + 1) * 86400000);
  const row = { id, n: tested.length };
  for (const [v, label] of [['temperature_2m', 'fresh'], ['temperature_2m_previous_day1', 'day1'], ['temperature_2m_previous_day2', 'day2']]) {
    const pairs = tested.map(t => { const sk = skillAt(t); const b = base(v, t); const s = sk ? s2(v, t, sk) : null; return (b == null || s == null) ? null : [b - obs.get(t), s - obs.get(t)]; }).filter(Boolean);
    row[label] = { n: pairs.length, base: mae(pairs.map(p => p[0])), s2: mae(pairs.map(p => p[1])), bBias: mean(pairs.map(p => p[0])), sBias: mean(pairs.map(p => p[1])) };
  }
  // 3 h after a report, both with the station shift (fresh run).
  const sh = tested.map(t => {
    const p = plusH(t, -3); if (!obs.has(p)) return null;
    const sk = skillAt(t); if (!sk) return null;
    const b = base('temperature_2m', t), bp = base('temperature_2m', p), s = s2('temperature_2m', t, sk), sp = s2('temperature_2m', p, sk);
    if ([b, bp, s, sp].some(x => x == null)) return null;
    return [(b - obs.get(t)) - W3 * (bp - obs.get(p)), (s - obs.get(t)) - W3 * (sp - obs.get(p))];
  }).filter(Boolean);
  row.shift = { n: sh.length, base: mae(sh.map(x => x[0])), s2: mae(sh.map(x => x[1])) };
  row.vres = vres;
  totals.push(row);
  const fmt = (r) => `${r.base.toFixed(2)} -> ${r.s2.toFixed(2)} (bias ${f2(r.bBias)} -> ${f2(r.sBias)}, n ${r.n})`;
  console.log(`${id} (${st.lat}, ${st.lon})${cfg ? ' cell Smart' : ' plain mean'}: ${obs.size} reports, ${tested.length} tested`);
  console.log(`   fresh run, at the report:     ${fmt(row.fresh)}`);
  console.log(`   day-before run (24-48 h):     ${fmt(row.day1)}`);
  console.log(`   two days before (48-72 h):    ${fmt(row.day2)}`);
  console.log(`   +3 h after a report + shift:  ${row.shift.base.toFixed(2)} -> ${row.shift.s2.toFixed(2)} (n ${row.shift.n})`);
}
const ok = totals.filter(r => r.day1.n > 0);
if (ok.length) {
  const avg = (k, f) => mean(ok.map(r => r[k][f]));
  console.log(`\nMean over ${ok.length} stations (MAE, base -> S2):`);
  for (const k of ['fresh', 'day1', 'day2', 'shift']) console.log(`   ${k.padEnd(6)} ${avg(k, 'base').toFixed(3)} -> ${avg(k, 's2').toFixed(3)}   worse at ${ok.filter(r => r[k].s2 > r[k].base + 0.005).map(r => r.id).join(' ') || 'none'}`);
}

if (ok.length) {
  console.log('\nVariants, mean MAE over the stations (base -> variant), and the worst station change:');
  for (const name of Object.keys(VARIANTS)) {
    const line = ['fresh', 'day1', 'day2'].map(k => {
      const b = mean(ok.map(r => r.vres[name][k].base)), v = mean(ok.map(r => r.vres[name][k].s));
      const worst = Math.max(...ok.map(r => r.vres[name][k].s / r.vres[name][k].base - 1));
      return `${k} ${b.toFixed(3)}->${v.toFixed(3)} (worst ${worst >= 0 ? '+' : ''}${(worst * 100).toFixed(0)}%)`;
    }).join('  ');
    console.log(`   ${name.padEnd(22)} ${line}`);
  }
}
