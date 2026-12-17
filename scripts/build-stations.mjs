// Builds bot/src/stations.js: the WMO stations of the world that the station
// correction (v1.73.0) can use. A station is kept when
//   1. it sent SYNOP reports to ogimet.com in the last 12 hours (one
//      getsynop request per WMO block 01-99, 10 s apart), and
//   2. its coordinates are known: the WMO station registry OSCAR/Surface
//      (wigos id 0-20000-0-<wmo>), else the NOAA GHCNh station list (WMO_ID
//      column), else the NOAA ISD station history (both public domain), else
//      an OSCAR station with a national wigos id 0-<country>-<n>-<wmo>, when
//      it is the only one and its territory already has official stations
//      in the same WMO block (so 73115, a Canadian village, is not taken for
//      a station of block 73).
// Stations that go silent later are skipped by the bot (it tries the next
// nearest), so run this again now and then to pick up new ones.
//
//   node scripts/build-stations.mjs [cache-dir]
// The cache dir keeps the downloaded files, so a second run asks nobody.
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CACHE = process.argv[2] || null;
const PAUSE_MS = 10000;
const WINDOW_H = 12;
if (CACHE && !existsSync(CACHE)) mkdirSync(CACHE, { recursive: true });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function get(name, url, pause = 0) {
  const f = CACHE ? join(CACHE, name) : null;
  if (f && existsSync(f)) return readFileSync(f, 'utf8');
  if (pause) await sleep(pause);
  const r = await fetch(url, { headers: { 'User-Agent': 'MeteoStarStationList/1.73 (+https://meteo-star.github.io/kharkiv-weather/)' } });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  const text = await r.text();
  if (f) writeFileSync(f, text);
  return text;
}

// ---- coordinates ----
const where = new Map(); // wmo -> { lat, lon }
const national = new Map(); // wmo-like number -> [{ lat, lon, territory }] from national wigos ids
let blockLandsAll = null;
const ok = (lat, lon) => Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180
  && !(Math.abs(lat) < 0.001 && Math.abs(lon) < 0.001);
{
  // OSCAR/Surface answers in pages of 50,000 stations.
  let page = 1, seen = 0, total = Infinity;
  const blockLands = new Map(); // "10" -> Set of territories with official stations
  while (seen < total && page <= 5) {
    const d = JSON.parse(await get(`oscar-p${page}.json`, `https://oscar.wmo.int/surface/rest/api/search/station?page=${page}`, page > 1 ? PAUSE_MS : 0));
    const list = Array.isArray(d.stationSearchResults) ? d.stationSearchResults : [];
    total = Number(d.totalCount) || 0;
    seen += list.length;
    for (const st of list) {
      const lat = Number(st.latitude), lon = Number(st.longitude);
      if (!ok(lat, lon)) continue;
      for (const w of st.wigosStationIdentifiers || []) {
        const id = String(w.wigosStationIdentifier || '');
        const m = /^0-20000-0-(\d{5})$/.exec(id);
        if (m) {
          if (!where.has(m[1])) where.set(m[1], { lat, lon });
          const b = m[1].slice(0, 2);
          if (!blockLands.has(b)) blockLands.set(b, new Set());
          blockLands.get(b).add(st.territory);
          continue;
        }
        const n = /^0-(\d+)-\d+-(\d{5})$/.exec(id);
        if (n && n[1] !== '20000') {
          if (!national.has(n[2])) national.set(n[2], []);
          national.get(n[2]).push({ lat, lon, territory: st.territory });
        }
      }
    }
    if (!list.length) break;
    page++;
  }
  blockLandsAll = blockLands;
  console.log(`OSCAR: ${where.size} WMO stations with coordinates (${seen} of ${total} stations read)`);
}
{
  const before = where.size;
  const text = await get('ghcnh-station-list.csv', 'https://www.ncei.noaa.gov/oa/global-historical-climatology-network/hourly/doc/ghcnh-station-list.csv');
  const lines = text.split(/\r?\n/).filter(Boolean);
  const head = lines[0].split(',');
  const [cLat, cLon] = ['LATITUDE', 'LONGITUDE'].map(n => head.indexOf(n));
  if (cLat < 0 || cLon < 0 || head[head.length - 3] !== 'WMO_ID') throw new Error('GHCNh: unexpected header ' + lines[0]);
  for (const line of lines.slice(1)) {
    // NAME may hold commas, so WMO_ID is counted from the end (WMO_ID, ICAO, ISO_CODE).
    const r = line.split(',');
    const wmo = r[r.length - 3];
    const lat = Number(r[cLat]), lon = Number(r[cLon]);
    if (/^\d{5}$/.test(wmo) && ok(lat, lon) && !where.has(wmo)) where.set(wmo, { lat, lon });
  }
  console.log(`GHCNh: ${where.size - before} more`);
}
{
  const text = await get('isd-history.csv', 'https://www.ncei.noaa.gov/pub/data/noaa/isd-history.csv');
  const cells = (line) => line.split('","').map(s => s.replace(/^"|"$/g, ''));
  const lines = text.split(/\r?\n/).filter(Boolean);
  const head = cells(lines[0]);
  const [cUsaf, cLat, cLon, cEnd] = ['USAF', 'LAT', 'LON', 'END'].map(n => head.indexOf(n));
  const best = new Map();
  for (const line of lines.slice(1)) {
    const r = cells(line);
    if (!/^\d{5}0$/.test(r[cUsaf]) || r[cUsaf].startsWith('99999') || !r[cLat] || !r[cLon]) continue;
    const lat = Number(r[cLat]), lon = Number(r[cLon]);
    if (!ok(lat, lon)) continue;
    const wmo = r[cUsaf].slice(0, 5);
    const prev = best.get(wmo);
    if (!prev || r[cEnd] > prev.end) best.set(wmo, { lat, lon, end: r[cEnd] });
  }
  let added = 0;
  for (const [wmo, s] of best) if (!where.has(wmo)) { where.set(wmo, { lat: s.lat, lon: s.lon }); added++; }
  console.log(`ISD history: ${added} more`);
}
{
  let added = 0;
  for (const [wmo, list] of national) {
    if (where.has(wmo) || list.length !== 1) continue;
    const lands = blockLandsAll && blockLandsAll.get(wmo.slice(0, 2));
    if (!lands || !lands.has(list[0].territory)) continue;
    where.set(wmo, { lat: list[0].lat, lon: list[0].lon });
    added++;
  }
  console.log(`OSCAR national ids: ${added} more`);
}

// ---- who reports now ----
const now = Date.now();
const stamp = (ms) => new Date(ms).toISOString().slice(0, 16).replace(/[-T:]/g, '');
let endMs = Math.floor(now / 3600000) * 3600000;
// A cached poll of ogimet younger than 6 hours is used again.
if (CACHE) {
  const tags = readdirSync(CACHE).map(f => /^ogimet-99-(\d{10})\.txt$/.exec(f)).filter(Boolean).map(m => m[1]).sort();
  const last = tags[tags.length - 1];
  if (last) {
    const ms = Date.UTC(+last.slice(0, 4), +last.slice(4, 6) - 1, +last.slice(6, 8), +last.slice(8, 10));
    if (now - ms < 6 * 3600000) endMs = ms;
  }
}
const tag = stamp(endMs).slice(0, 10);
const active = new Set();
for (let b = 1; b <= 99; b++) {
  const block = String(b).padStart(2, '0');
  let text = '';
  try {
    text = await get(`ogimet-${block}-${tag}.txt`,
      `https://www.ogimet.com/cgi-bin/getsynop?block=${block}&begin=${stamp(endMs - WINDOW_H * 3600000)}&end=${stamp(endMs)}`, PAUSE_MS);
  } catch (e) {
    console.log(`block ${block}: ${e.message}`);
    continue;
  }
  const before = active.size;
  for (const line of text.split('\n')) {
    const id = line.slice(0, 5);
    if (/^\d{5}$/.test(id) && line.includes('AAXX')) active.add(id);
  }
  console.log(`block ${block}: +${active.size - before}`);
}
console.log(`ogimet: ${active.size} stations reported in the last ${WINDOW_H} h`);

const rows = [...active].filter(id => where.has(id)).sort()
  .map(id => `${id}:${Math.round(where.get(id).lat * 1000)}:${Math.round(where.get(id).lon * 1000)}`);
const missing = [...active].filter(id => !where.has(id));
console.log(`kept ${rows.length}; ${missing.length} reporting stations have no coordinates (left out)`);
const out = `// Generated by scripts/build-stations.mjs on ${new Date(now).toISOString().slice(0, 10)}: ${rows.length} WMO
// stations that sent SYNOP reports to ogimet.com in the ${WINDOW_H} hours before, with
// coordinates from the WMO registry OSCAR/Surface, the NOAA GHCNh station list or
// the NOAA ISD station history (see the script for the order). Each entry is "wmo:lat:lon", latitude and longitude in
// thousandths of a degree.
export const SYNOP_STATIONS = '${rows.join(',')}';
`;
writeFileSync(join(ROOT, 'bot', 'src', 'stations.js'), out);
console.log(`bot/src/stations.js: ${(out.length / 1024).toFixed(0)} KB`);
