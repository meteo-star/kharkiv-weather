// Backtest: is Smart too cold (or too warm) at some hours of the day at the
// WMO station 34300 Kharkiv, and does a bias by the hour of the day help?
// For every SYNOP report it takes Smart at the report hour the way the bot
// builds it (weighted mean of the 8 debiased members, the weights and debias
// of one accuracy cell), from the Open-Meteo previous-runs API in two ages:
// the freshest run (lead 0-12 h) and the run of the day before (lead 24-48 h).
// Errors are split by the local hour (Kyiv, UTC+2 in winter) and by the
// reported total cloud (overcast N >= 7 or not), per member too.
// Then it tries, walk-forward (each day only learns from the days before it):
//   H: Smart minus its mean error at the same local hour over the past D days;
//   and the same together with the station correction the bot applies
//   (shift by the error of the last report, weight exp(-(k/6)^2)), checked at
//   the next report 3 h later, which is the real case between two reports.
//
//   node scripts/backtest-night-bias.mjs <acc-cell.json> [YYYY-MM-DD start] [YYYY-MM-DD end]
// The cell is a KV value acc:loc:<lat1>_<lon1> (for the weights and debias).
// 2 requests: ogimet and Open-Meteo.
process.env.TZ = 'UTC';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const STATION = { id: '34300', lat: 49.9278, lon: 36.2822 };
const MODELS = ['ecmwf_ifs025', 'ecmwf_aifs025_single', 'gfs_seamless', 'icon_seamless',
  'gem_seamless', 'jma_seamless', 'meteofrance_seamless', 'ukmo_seamless'];
const LOCAL_OFFSET_H = 2;
const DECAY_H = 6;

// ---- the bot's Smart config, from the real code ----
const src = readFileSync(join(ROOT, 'bot', 'src', 'index.js'), 'utf8')
  .replace(/import\s*\{\s*WorkerEntrypoint\s*\}\s*from\s*['"]cloudflare:workers['"];?/, 'class WorkerEntrypoint {}')
  .replace(/from\s*['"]\.\/i18n\.js['"]/, `from ${JSON.stringify(pathToFileURL(join(ROOT, 'bot', 'src', 'i18n.js')).href)}`)
  .replace(/from\s*['"]\.\/stations\.js['"]/, `from ${JSON.stringify(pathToFileURL(join(ROOT, 'bot', 'src', 'stations.js')).href)}`)
  + '\nexport { getSmartConfig };\n';
const tmp = join(tmpdir(), `meteo-night-bias-${process.pid}.mjs`);
writeFileSync(tmp, src);
let mod;
try { mod = await import(pathToFileURL(tmp).href); } finally { unlinkSync(tmp); }
const cellJson = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const env = { STATS: { async get() { return cellJson; } } };
const cfg = await mod.getSmartConfig(env, 49.9, 36.0);
if (!cfg) { console.error('no Smart config from the cell'); process.exit(1); }

const day = (d) => d.toISOString().slice(0, 10);
const end = process.argv[4] || day(new Date());
const start = process.argv[3] || day(new Date(Date.parse(end) - 45 * 86400000));
const stamp = (iso, hhmm) => iso.replaceAll('-', '') + hhmm;

// ---- reports: temperature and total cloud ----
const synopText = await (await fetch(`https://www.ogimet.com/cgi-bin/getsynop?block=${STATION.id}&begin=${stamp(start, '0000')}&end=${stamp(end, '2359')}`)).text();
const obs = new Map(); // "YYYY-MM-DDTHH:00" UTC -> { t, n }
for (const line of synopText.split('\n')) {
  const p = line.trim().split(',');
  if (p.length < 7 || p[0] !== STATION.id) continue;
  const toks = p.slice(6).join(',').replace(/=+\s*$/, '').split(/\s+/);
  const a = toks.indexOf('AAXX');
  if (a < 0 || toks[a + 2] !== STATION.id) continue;
  const nGroup = toks[a + 4] || '';
  const n = /^\d/.test(nGroup) ? Number(nGroup[0]) : null; // 9 = sky not seen
  for (let i = a + 5; i < toks.length; i++) {
    const g = toks[i];
    if (g === '333' || g === 'NIL') break;
    if (/^1[01]\d{3}$/.test(g)) {
      obs.set(`${p[1]}-${p[2]}-${p[3]}T${p[4]}:00`, { t: (g[1] === '1' ? -1 : 1) * Number(g.slice(2)) / 10, n: n === 9 ? null : n });
      break;
    }
  }
}

// ---- forecasts ----
const params = new URLSearchParams({
  latitude: String(STATION.lat), longitude: String(STATION.lon),
  hourly: 'temperature_2m,temperature_2m_previous_day1',
  models: MODELS.join(','), timezone: 'GMT', start_date: start, end_date: end
});
const om = await (await fetch(`https://previous-runs-api.open-meteo.com/v1/forecast?${params}`)).json();
if (!om.hourly) { console.error('Open-Meteo:', om.reason || 'no data'); process.exit(1); }
const idx = new Map(om.hourly.time.map((t, i) => [t, i]));
const member = (variable, m, t) => { const i = idx.get(t); const v = i == null ? null : om.hourly[`${variable}_${m}`]?.[i]; return typeof v === 'number' ? v : null; };
const smartAt = (variable, t) => {
  let s = 0, w = 0, n = 0;
  for (const m of MODELS) {
    const v = member(variable, m, t);
    if (v == null) continue;
    const pm = cfg.perModel[m];
    s += (v - pm.biasMid) * pm.tempW; w += pm.tempW; n++;
  }
  return n >= 6 && w > 0 ? s / w : null;
};

const mean = (xs) => xs.length ? xs.reduce((s, v) => s + v, 0) / xs.length : NaN;
const mae = (xs) => mean(xs.map(Math.abs));
const f2 = (v) => Number.isFinite(v) ? (v >= 0 ? '+' : '') + v.toFixed(2) : '  -  ';
const localHour = (t) => (Number(t.slice(11, 13)) + LOCAL_OFFSET_H) % 24;
const plusHours = (iso, k) => new Date(Date.parse(`${iso}Z`) + k * 3600000).toISOString().slice(0, 16);
const HOURS = [2, 5, 8, 11, 14, 17, 20, 23];

console.log(`Station ${STATION.id}, ${start} .. ${end}: ${obs.size} reports. Error = forecast - report (minus: forecast too cold).\n`);
console.log('Smart weights (tempW) and debias (biasMid) of the cell:');
console.log('  ' + MODELS.map(m => `${m.split('_')[0]} ${cfg.perModel[m].tempW.toFixed(2)}/${f2(cfg.perModel[m].biasMid)}`).join('  '));

for (const [variable, label] of [['temperature_2m', 'FRESHEST RUN (lead 0-12 h)'], ['temperature_2m_previous_day1', 'RUN OF THE DAY BEFORE (lead 24-48 h)']]) {
  const rows = [];
  for (const [t, o] of obs) {
    const s = smartAt(variable, t);
    if (s == null) continue;
    const per = {};
    for (const m of MODELS) { const v = member(variable, m, t); per[m] = v == null ? null : v - o.t; }
    rows.push({ t, h: localHour(t), e: s - o.t, n: o.n, per });
  }
  console.log(`\n=== ${label}: ${rows.length} reports, Smart bias ${f2(mean(rows.map(r => r.e)))}, MAE ${mae(rows.map(r => r.e)).toFixed(2)}`);
  console.log('local h   n   Smart bias  MAE  | overcast bias (n) | not overcast bias (n) | members bias: ' + MODELS.map(m => m.split('_')[0].slice(0, 5)).join(' '));
  for (const h of HOURS) {
    const r = rows.filter(x => x.h === h);
    const ov = r.filter(x => x.n != null && x.n >= 7), cl = r.filter(x => x.n != null && x.n < 7);
    const memb = MODELS.map(m => f2(mean(r.map(x => x.per[m]).filter(v => v != null))).padStart(5)).join(' ');
    console.log(`  ${String(h).padStart(2)}:00 ${String(r.length).padStart(4)}   ${f2(mean(r.map(x => x.e)))}   ${mae(r.map(x => x.e)).toFixed(2)} | ${f2(mean(ov.map(x => x.e)))} (${String(ov.length).padStart(3)})   | ${f2(mean(cl.map(x => x.e)))} (${String(cl.length).padStart(3)})       | ${memb}`);
  }

  // ---- walk-forward bias by the local hour ----
  const byT = new Map(rows.map(r => [r.t, r]));
  const learnedBias = (r, D, ov) => {
    const t0 = Date.parse(`${r.t}Z`);
    const past = rows.filter(x => x.h === r.h && Date.parse(`${x.t}Z`) < t0 - 3600000 && Date.parse(`${x.t}Z`) >= t0 - D * 86400000
      && (ov == null || (x.n != null && (x.n >= 7) === ov)));
    return past.length >= Math.min(7, D / 2) ? mean(past.map(x => x.e)) : 0;
  };
  const tested = rows.filter(r => Date.parse(`${r.t}Z`) >= Date.parse(`${start}T00:00Z`) + 14 * 86400000);
  console.log(`\n  walk-forward over the last ${tested.length} reports (the first 14 days only teach):`);
  console.log(`    at the report hour, no station shift:  Smart MAE ${mae(tested.map(r => r.e)).toFixed(2)}`);
  for (const D of [7, 14, 21, 30]) {
    const errs = tested.map(r => r.e - learnedBias(r, D));
    console.log(`      H(${String(D).padStart(2)} days): MAE ${mae(errs).toFixed(2)}  bias ${f2(mean(errs))}   | night 20-08 only: ${mae(tested.filter(r => r.h >= 20 || r.h <= 8).map(r => r.e)).toFixed(2)} -> ${mae(tested.filter(r => r.h >= 20 || r.h <= 8).map(r => r.e - learnedBias(r, D))).toFixed(2)}`);
  }
  // With the station shift: at report t0 the bot knows e0, forecasts t0 + 3 h.
  const w3 = Math.exp(-((3 / DECAY_H) ** 2));
  const pairs = tested.map(r => [r, byT.get(plusHours(r.t, -3))]).filter(([, p]) => p);
  console.log(`    3 h after a report, with the station shift (${pairs.length} pairs):`);
  console.log(`      Smart + shift: MAE ${mae(pairs.map(([r, p]) => r.e - w3 * p.e)).toFixed(2)}   (no shift ${mae(pairs.map(([r]) => r.e)).toFixed(2)})`);
  for (const D of [7, 14, 21, 30]) {
    const errs = pairs.map(([r, p]) => { const er = r.e - learnedBias(r, D), ep = p.e - learnedBias(p, D); return er - w3 * ep; });
    const night = pairs.filter(([r]) => r.h >= 20 || r.h <= 8);
    const nightBase = mae(night.map(([r, p]) => r.e - w3 * p.e));
    const nightH = mae(night.map(([r, p]) => (r.e - learnedBias(r, D)) - w3 * (p.e - learnedBias(p, D))));
    console.log(`      H(${String(D).padStart(2)} days) + shift: MAE ${mae(errs).toFixed(2)}   | night 20-08: ${nightBase.toFixed(2)} -> ${nightH.toFixed(2)}`);
  }
  // ---- walk-forward debias and weights of the members by the station ----
  // S1: each member minus its own mean error at the station over the past D
  // days (in place of the cell's ERA5 debias), the cell's weights.
  // S2: as S1, and the weights 1 / (MSE + 0.25) of the debiased members.
  const variantAt = (r, D, withWeights) => {
    const t0 = Date.parse(`${r.t}Z`);
    const past = rows.filter(x => Date.parse(`${x.t}Z`) < t0 - 3600000 && Date.parse(`${x.t}Z`) >= t0 - D * 86400000);
    if (past.length < 40) return null;
    let s = 0, w = 0;
    for (const m of MODELS) {
      const v = r.per[m];
      if (v == null) continue;
      const pe = past.map(x => x.per[m]).filter(e => e != null);
      if (pe.length < 20) continue;
      const b = mean(pe);
      const wt = withWeights ? 1 / (mean(pe.map(e => (e - b) ** 2)) + 0.25) : cfg.perModel[m].tempW;
      s += (v - b) * wt; w += wt;
    }
    return w > 0 ? s / w : null; // already an error: member error minus its bias
  };
  for (const withWeights of [false, true]) {
    for (const D of [14, 30]) {
      const ok = tested.map(r => [r, variantAt(r, D, withWeights)]).filter(([, e]) => e != null);
      const okPairs = pairs.map(([r, p]) => [r, p, variantAt(r, D, withWeights), variantAt(p, D, withWeights)]).filter(x => x[2] != null && x[3] != null);
      console.log(`    ${withWeights ? 'S2 station debias + weights' : 'S1 station debias'} (${D} days): at the report ${mae(ok.map(([r]) => r.e)).toFixed(2)} -> ${mae(ok.map(([, e]) => e)).toFixed(2)} (bias ${f2(mean(ok.map(([, e]) => e)))})`
        + `   | +3 h with shift ${mae(okPairs.map(([r, p]) => r.e - w3 * p.e)).toFixed(2)} -> ${mae(okPairs.map(([, , er, ep]) => er - w3 * ep)).toFixed(2)}`);
    }
  }
  // The worst misses: does H help where it matters?
  const worst = [...tested].sort((a, b) => Math.abs(b.e) - Math.abs(a.e)).slice(0, 12);
  console.log('    12 largest Smart misses at a report: time UTC, local h, cloud, Smart error -> with H(14)');
  for (const r of worst) console.log(`      ${r.t}  ${String(r.h).padStart(2)}  N=${r.n ?? '?'}  ${f2(r.e)} -> ${f2(r.e - learnedBias(r, 14))}`);
}
