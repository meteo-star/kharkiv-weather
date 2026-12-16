// Backtest of the Smart DAILY precipitation formula (v1.71.0).
//
// Input: a folder with accuracy cells exported from the bot KV, one JSON per
// cell, named like 50.0_36.2.json. Export them with:
//   cd bot && npx wrangler kv key list --binding STATS --prefix "acc:loc:" --remote
//   cd bot && npx wrangler kv key get "acc:loc:50.0_36.2" --binding STATS --remote > <dir>/50.0_36.2.json
//
// Each record keeps the daily forecast of every model made two days ahead and
// the observed day (ERA5 archive). For every day the Smart precipitation
// weights are rebuilt from records known at forecast time only (walk-forward,
// the same formula as smartStatsFromRecords / smartWeightsWorker in the bot),
// then each candidate formula is scored. Event: observed sum >= 0.5 mm.
//
// Usage: node scripts/backtest-smart-precip.mjs <dir> [walk|insample|uniform]
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const DIR = process.argv[2];
const MODE = process.argv[3] || 'walk';
if (!DIR) { console.error('usage: node scripts/backtest-smart-precip.mjs <dir> [walk|insample|uniform]'); process.exit(1); }

const WET = 0.5;          // event threshold, = WET_DAY_MM on the site
const SHOW = 0.3;         // display threshold of the blue drop, = WET_SHOW_DEFAULT
const ALPHA = 2, EPS = 0.5, MIN_N = 3, FULL_N = 10;
const MODELS = ['ecmwf', 'aifs', 'gfs', 'icon', 'gem', 'jma', 'mf', 'ukmo'];

function precipStats(records) {
  const acc = {};
  for (const rec of records) {
    if (!rec.actual || rec.actualSource !== 'archive' || typeof rec.actual.precipSum !== 'number') continue;
    const a = rec.actual.precipSum;
    for (const id of MODELS) {
      const p = rec.predictions[id];
      if (!p || typeof p.precipSum !== 'number') continue;
      const s = acc[id] || (acc[id] = { h: 0, m: 0, f: 0, amt: 0, n: 0 });
      const pw = p.precipSum >= WET, aw = a >= WET;
      if (pw && aw) s.h++; else if (aw) s.m++; else if (pw) s.f++;
      s.amt += Math.abs(p.precipSum - a); s.n++;
    }
  }
  const out = {};
  for (const [id, s] of Object.entries(acc)) {
    const ev = s.h + s.m + s.f;
    out[id] = { score: (ev ? (1 - s.h / ev) * 100 / 12.5 : 0) + (s.n ? Math.min(s.amt / s.n, 6) / 2 : 0), n: s.n };
  }
  return out;
}

function precipWeights(st, ids) {
  const uni = 1 / ids.length, raw = {};
  let useful = 0, minN = Infinity;
  for (const id of ids) {
    const s = st[id];
    if (!s || s.n < MIN_N) { raw[id] = null; continue; }
    raw[id] = 1 / Math.pow(s.score + EPS, ALPHA); useful++; minN = Math.min(minN, s.n);
  }
  if (useful < Math.max(2, Math.ceil(ids.length / 2))) return Object.fromEntries(ids.map(id => [id, uni]));
  const valid = Object.values(raw).filter(v => v != null).sort((a, b) => a - b);
  const med = valid[Math.floor(valid.length / 2)];
  for (const id of ids) if (raw[id] == null) raw[id] = med;
  const sum = Object.values(raw).reduce((a, b) => a + b, 0);
  const sharp = Math.max(0, Math.min(1, (minN - MIN_N) / (FULL_N - MIN_N)));
  return Object.fromEntries(ids.map(id => [id, raw[id] / sum * sharp + uni * (1 - sharp)]));
}

// Weighted quantile with the same step rule as weightedMedian (q = 0.5).
function wQuantile(pairs, q) {
  const s = pairs.slice().sort((a, b) => a.v - b.v), tot = s.reduce((x, p) => x + p.w, 0);
  let acc = 0;
  for (const p of s) { acc += p.w; if (acc >= tot * q - 1e-12) return p.v; }
  return s[s.length - 1].v;
}
const wMean = pairs => pairs.reduce((x, p) => x + p.v * p.w, 0) / pairs.reduce((x, p) => x + p.w, 0);
const r1 = x => Math.round(x * 10) / 10;

const CANDIDATES = {
  median: P => wQuantile(P, 0.5),                 // up to v1.70.0
  mean: P => wMean(P),                            // v1.71.0
  blend: P => (wQuantile(P, 0.5) + wMean(P)) / 2,
  q67: P => wQuantile(P, 0.67),
};

function evalCell(file) {
  const recs = JSON.parse(readFileSync(join(DIR, file), 'utf8')).records
    .filter(r => r.predictions).sort((x, y) => (x.date < y.date ? -1 : 1));
  const rows = [];
  for (const rec of recs) {
    if (!rec.actual || rec.actualSource !== 'archive' || typeof rec.actual.precipSum !== 'number') continue;
    // Forecast made two days ahead, the archive lags two more days.
    const cut = new Date(Date.parse(rec.date) - 4 * 864e5).toISOString().slice(0, 10);
    const ids = MODELS.filter(id => rec.predictions[id] && typeof rec.predictions[id].precipSum === 'number');
    if (ids.length < 4) continue;
    const w = MODE === 'uniform' ? Object.fromEntries(ids.map(id => [id, 1 / ids.length]))
      : precipWeights(precipStats(MODE === 'insample' ? recs : recs.filter(r => r.date <= cut)), ids);
    const P = ids.map(id => ({ v: rec.predictions[id].precipSum, w: w[id] }));
    const row = { cell: file, date: rec.date, act: rec.actual.precipSum };
    for (const [k, f] of Object.entries(CANDIDATES)) row[k] = r1(f(P));
    row.avg = rec.predictions.avg ? r1(rec.predictions.avg.precipSum) : null;
    rows.push(row);
  }
  return rows;
}

function metrics(rows, k) {
  let h = 0, m = 0, f = 0, sh = 0, sm = 0, sf = 0, amt = 0, sq = 0, n = 0, wetBias = 0, wetN = 0;
  for (const r of rows) {
    const p = r[k];
    if (typeof p !== 'number') continue;
    const aw = r.act >= WET;
    if (p >= WET && aw) h++; else if (aw) m++; else if (p >= WET) f++;
    if (p >= SHOW && aw) sh++; else if (aw) sm++; else if (p >= SHOW) sf++;
    amt += Math.abs(p - r.act); sq += (p - r.act) ** 2; n++;
    if (aw) { wetBias += p - r.act; wetN++; }
  }
  const miss = (1 - h / (h + m + f)) * 100, mae = amt / n;
  return {
    days: n, wet: wetN, 'miss %': Math.round(miss), missed: m, false: f,
    'shown miss %': Math.round((1 - sh / (sh + sm + sf)) * 100),
    mae: +mae.toFixed(2), rmse: +Math.sqrt(sq / n).toFixed(2), 'wet bias': +(wetBias / wetN).toFixed(2),
    score: +(miss / 12.5 + Math.min(mae, 6) / 2).toFixed(3),
  };
}

const files = readdirSync(DIR).filter(f => /^-?\d+\.\d_-?\d+\.\d\.json$/.test(f));
const all = files.flatMap(evalCell);
console.log(`Weights: ${MODE}. Cells: ${files.length}. Days: ${all.length}. Event: observed >= ${WET} mm.`);
console.log('Note: neighbouring cells share weather; read the per-cell tables as one sample, not several.');
const table = rows => Object.fromEntries([...Object.keys(CANDIDATES), 'avg'].map(k => [k, metrics(rows, k)]));
console.log('\nAll cells'); console.table(table(all));
for (const f of files) {
  const rows = all.filter(r => r.cell === f);
  if (rows.length >= 20) { console.log(`\n${f} (${rows[0].date} .. ${rows[rows.length - 1].date})`); console.table(table(rows)); }
}
