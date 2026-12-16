// Backtest of the station correction (v1.70.0, bot/src/index.js and app.js).
// For every SYNOP report of the WMO station 34300 Kharkiv in the period it
// takes the error of the forecast at the report hour (report - forecast) and
// checks how the forecast 3, 6, 9 and 12 hours later does with and without
// the shift error * w(k), w(k) = exp(-(k / 6)^2), the weight the bot uses.
// The forecast is the plain mean of the 8 Smart members at the station from
// the Open-Meteo previous-runs API, in two ages: the freshest run for each
// hour (lead 0-12 h) and the run of the day before (lead 24-48 h). The real
// case lies between them.
//
//   node scripts/backtest-station.mjs [YYYY-MM-DD start] [YYYY-MM-DD end]
// Default: the 45 days up to yesterday (UTC). 2 requests: ogimet and Open-Meteo.
const STATION = { id: '34300', lat: 49.9278, lon: 36.2822 };
const MODELS = ['ecmwf_ifs025', 'ecmwf_aifs025_single', 'gfs_seamless', 'icon_seamless',
  'gem_seamless', 'jma_seamless', 'meteofrance_seamless', 'ukmo_seamless'];
const DECAY_H = 6;
const HORIZON_H = 12;
const LEADS = [3, 6, 9, 12];
const BIG = 1.5; // a "big miss" at the report hour, °C

const weight = (k) => (k >= 0 && k <= HORIZON_H) ? Math.exp(-((k / DECAY_H) ** 2)) : 0;
const day = (d) => d.toISOString().slice(0, 10);
const yesterday = new Date(Date.now() - 86400000);
const end = process.argv[3] || day(yesterday);
const start = process.argv[2] || day(new Date(Date.parse(end) - 44 * 86400000));
const stamp = (iso, hhmm) => iso.replaceAll('-', '') + hhmm;

// ---- reports ----
const synopUrl = `https://www.ogimet.com/cgi-bin/getsynop?block=${STATION.id}&begin=${stamp(start, '0000')}&end=${stamp(end, '2359')}`;
const synopText = await (await fetch(synopUrl)).text();
const obs = new Map(); // "YYYY-MM-DDTHH:00" (UTC) -> °C
for (const line of synopText.split('\n')) {
  const p = line.trim().split(',');
  if (p.length < 7 || p[0] !== STATION.id) continue;
  const toks = p.slice(6).join(',').replace(/=+\s*$/, '').split(/\s+/);
  const a = toks.indexOf('AAXX');
  if (a < 0 || toks[a + 2] !== STATION.id) continue;
  for (let i = a + 5; i < toks.length; i++) {
    const g = toks[i];
    if (g === '333' || g === 'NIL') break;
    if (/^1[01]\d{3}$/.test(g)) {
      obs.set(`${p[1]}-${p[2]}-${p[3]}T${p[4]}:00`, (g[1] === '1' ? -1 : 1) * Number(g.slice(2)) / 10);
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
const ensemble = (variable) => {
  const out = new Map();
  om.hourly.time.forEach((t, i) => {
    const vals = MODELS.map(m => om.hourly[`${variable}_${m}`]?.[i]).filter(v => typeof v === 'number');
    if (vals.length >= 6) out.set(t, vals.reduce((s, v) => s + v, 0) / vals.length);
  });
  return out;
};

const mean = (xs) => xs.reduce((s, v) => s + v, 0) / xs.length;
const plusHours = (iso, k) => new Date(Date.parse(`${iso}Z`) + k * 3600000).toISOString().slice(0, 16);
console.log(`Station ${STATION.id} Kharkiv, ${start} .. ${end}: ${obs.size} reports, weight exp(-(k/${DECAY_H})^2)\n`);
for (const [variable, label] of [['temperature_2m', 'freshest run (lead 0-12 h)'], ['temperature_2m_previous_day1', 'run of the day before (lead 24-48 h)']]) {
  const fc = ensemble(variable);
  const err = new Map();
  for (const [t, v] of obs) if (fc.has(t)) err.set(t, v - fc.get(t));
  console.log(`${label}: mean error at the reports ${mean([...err.values()]).toFixed(2)} °C, MAE ${mean([...err.values()].map(Math.abs)).toFixed(2)} °C`);
  console.log('  lead   pairs   MAE without -> with   gain   | big misses: without -> with');
  for (const k of LEADS) {
    const pairs = [];
    for (const [t, e0] of err) { const later = err.get(plusHours(t, k)); if (later != null) pairs.push([e0, later]); }
    const without = mean(pairs.map(([, e]) => Math.abs(e)));
    const withCorr = mean(pairs.map(([e0, e]) => Math.abs(e - e0 * weight(k))));
    const big = pairs.filter(([e0]) => Math.abs(e0) >= BIG);
    const bigWithout = big.length ? mean(big.map(([, e]) => Math.abs(e))) : NaN;
    const bigWith = big.length ? mean(big.map(([e0, e]) => Math.abs(e - e0 * weight(k)))) : NaN;
    const gain = (1 - withCorr / without) * 100;
    console.log(`  +${String(k).padStart(2)} h  ${String(pairs.length).padStart(5)}   ${without.toFixed(2)} -> ${withCorr.toFixed(2)}   ${gain >= 0 ? '-' : '+'}${Math.abs(gain).toFixed(0).padStart(2)} %  | ${bigWithout.toFixed(2)} -> ${bigWith.toFixed(2)} (n=${big.length})`);
  }
  console.log('');
}
