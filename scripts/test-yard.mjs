// Test of the yard thermometer log (v1.74.0): the real code of bot/src/index.js
// (block YARD THERMOMETER LOG) with Telegram, KV, OpenStreetMap, ogimet and the
// forecast replaced by stubs. Nothing is sent anywhere.
// Run: node scripts/test-yard.mjs
import { readFileSync } from 'node:fs';
import { t } from '../bot/src/i18n.js';

const bot = readFileSync(new URL('../bot/src/index.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
function slice(src, from, to) {
  const a = src.indexOf(from);
  const b = src.indexOf(to, a);
  if (a === -1 || b === -1) throw new Error(`block not found: ${from} ... ${to}`);
  return src.slice(a, b);
}

const code =
  slice(bot, 'function esc(s)', '\n}\n') + '\n}\n' +
  slice(bot, 'function parseSynopAll(text, stationId)', '// The newest report that has a temperature') +
  slice(bot, 'function ogimetStamp(ms)', 'async function stationFetch') +
  slice(bot, 'function weatherNowRound1(v)', '\n}\n') + '\n}\n' +
  slice(bot, 'function weatherNowValidCoords(lat, lon)', '\n}\n') + '\n}\n' +
  slice(bot, 'function placeLang(raw)', '\n}\n') + '\n}\n' +
  slice(bot, '// YARD THERMOMETER LOG (v1.74.0)', 'export class WeatherNow');

const sent = [];
const stub = {
  reports: '',         // ogimet text
  fc: null,            // fetchWeather result
  stations: [{ id: '34300', lat: 49.924, lon: 36.29, distKm: 11.8 }]
};
const mod = new Function('t', 'stub', 'sent', `
  const PLACE_UA = 'test';
  const sleep = async () => {};
  const sendMessage = async (env, chatId, text) => { sent.push({ chatId: String(chatId), text }); return { ok: true }; };
  const fetchWeather = async () => stub.fc;
  const nearbyStations = () => stub.stations.slice(0, 1);
  const stationFetch = async () => ({ ok: true, text: async () => stub.reports });
  ${code};
  return { parseYardReading, yardCmp, yardClock, yardMomentOf, yardForecastAt, yardStationAt, yardSummary, yardFmt,
           runYardReminder, handleYardReading, handleYard, yardLoad };
`)(t, stub, sent);

let failed = 0;
const assert = (cond, name, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`);
  if (!cond) failed++;
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------- 1. Parsing replies ----------
const P = mod.parseYardReading;
assert(same(P('-3'), { temps: [-3], place: null, hm: null }), '"-3"');
assert(same(P('−3'), { temps: [-3], place: null, hm: null }), 'minus sign U+2212');
assert(same(P('минус 3'), { temps: [-3], place: null, hm: null }), '"минус 3"');
assert(same(P('-5 и -4'), { temps: [-5, -4], place: null, hm: null }), 'two thermometers "-5 и -4"');
assert(same(P('-5 -4'), { temps: [-5, -4], place: null, hm: null }), 'two thermometers "-5 -4"');
assert(same(P('-2,5°C'), { temps: [-2.5], place: null, hm: null }), '"-2,5°C"');
assert(same(P('+1'), { temps: [1], place: null, hm: null }), '"+1"');
assert(same(P('0'), { temps: [0], place: null, hm: null }), '"0"');
assert(same(P('Буды -3'), { temps: [-3], place: 'буды', hm: null }), 'place before the number');
assert(same(P('в 7:30 было -5'), { temps: [-5], place: null, hm: '07:30' }), 'time and filler words');
assert(same(P('19:30 Высокий -1 -2'), { temps: [-1, -2], place: 'высокий', hm: '19:30' }), 'time, place, two values');
assert(same(P('Дворічна -4'), { temps: [-4], place: 'дворічна', hm: null }), 'a town that starts like a filler word stays a place');
assert(P('сколько будет завтра -5 или меньше?') === null, 'a sentence is not a reading');
assert(P('/yard') === null, 'a command is not a reading');
assert(P('привет') === null, 'no number is not a reading');
assert(P('-5 -4 -3') === null, 'three numbers is not a reading');
assert(P('-75') === null, 'out of range is not a reading');
assert(P('18.12 -3') === null, 'a date is not a reading');

// ---------- 2. Kyiv clock ----------
const winter = Date.UTC(2026, 11, 18, 5, 30);   // 07:30 EET
const summer = Date.UTC(2026, 6, 10, 4, 30);    // 07:30 EEST
assert(mod.yardClock(winter).hm === '07:30' && mod.yardClock(winter).dm === '18.12', 'winter 05:30 UTC is 07:30 Kyiv');
assert(mod.yardClock(summer).hm === '07:30', 'summer 04:30 UTC is 07:30 Kyiv');
const now = Date.UTC(2026, 11, 18, 7, 24);      // 09:24 Kyiv
assert(mod.yardMomentOf('07:30', now) === Date.UTC(2026, 11, 18, 5, 30), '"07:30" said at 09:24 is today 07:30');
assert(mod.yardMomentOf('23:50', Date.UTC(2026, 11, 17, 22, 10)) === Date.UTC(2026, 11, 17, 21, 50), '"23:50" said at 00:10 is yesterday');
assert(mod.yardMomentOf('09:00', Date.UTC(2026, 11, 18, 5, 0)) === null, '"09:00" said at 07:00 would be 22 h ago: refused');

// ---------- 3. Forecast and station at a moment ----------
const fc = { utcOffsetSec: 7200, hourly: { time: ['2026-12-18T08:00', '2026-12-18T09:00', '2026-12-18T10:00'], temperature_2m: [-4.4, -3.9, -3.3] } };
const at0924 = Date.UTC(2026, 11, 18, 7, 24);
assert(Math.abs(mod.yardForecastAt(fc, at0924) - (-3.9 + 0.6 * 0.4)) < 1e-9, 'forecast at 09:24 lies between 09:00 and 10:00');
assert(mod.yardForecastAt(fc, Date.UTC(2026, 11, 18, 8, 0)) === -3.3, 'forecast on the last hour');
assert(mod.yardForecastAt(fc, Date.UTC(2026, 11, 18, 5, 0)) === null, 'forecast before the first hour: none');
const rep = new Map([[Date.UTC(2026, 11, 18, 6, 0), -4.6], [Date.UTC(2026, 11, 18, 8, 51), -3.0]]);
assert(Math.abs(mod.yardStationAt(rep, at0924) - (-4.6 + 1.6 * 84 / 180)) < 1e-9, 'station between 08:00 and 11:00 (hh:51 counts as the next hour)');
assert(mod.yardStationAt(new Map([[Date.UTC(2026, 11, 18, 0, 0), -4.7], [Date.UTC(2026, 11, 18, 6, 0), -4.6]]), Date.UTC(2026, 11, 18, 3, 0)) === null,
  'a 6-hour gap between reports: no value');
assert(mod.yardStationAt(new Map([[Date.UTC(2026, 11, 18, 6, 0), -4.6]]), at0924) === null, 'no report after the reading yet: no value');
assert(mod.yardCmp(0.3, 'ru') === 'у вас теплее на 0,3°' && mod.yardCmp(-1.2, 'ru') === 'у вас холоднее на 1,2°'
  && mod.yardCmp(0.04, 'ru') === 'у вас так же' && mod.yardCmp(2, 'ru', true) === 'теплее на 2°',
  'comparison in words, not a bare +0,3° that reads like the reading', [mod.yardCmp(0.3, 'ru'), mod.yardCmp(-1.2, 'ru'), mod.yardCmp(0.04, 'ru')].join(' | '));
assert(mod.yardFmt(0.8, 'ru', true) === '+0,8' && mod.yardFmt(-3, 'ru') === '-3' && mod.yardFmt(-0.04, 'en', true) === '0',
  'number format', [mod.yardFmt(0.8, 'ru', true), mod.yardFmt(-3, 'ru'), mod.yardFmt(-0.04, 'en', true)].join(' '));

// ---------- 4. Reminder ----------
const kv = new Map();
const KV = {
  get: async (k, o) => { const v = kv.get(k); return v == null ? null : (o && o.type === 'json' ? JSON.parse(v) : v); },
  put: async (k, v) => { kv.set(k, v); },
  delete: async (k) => { kv.delete(k); }
};
const subs = new Map([['sub:151', JSON.stringify({ name: 'Высокий', lat: 49.9, lon: 36.21, lang: 'ru' })]]);
const SUBS = { get: async (k, o) => { const v = subs.get(k); return v == null ? null : JSON.parse(v); } };
const env = { ADMIN_USER_ID: '151', STATS: KV, SUBSCRIPTIONS: SUBS };

// The Smart forecast around a moment: the same temperature in every hour.
const fcAt = (ms, temp, offH = 2) => {
  const h0 = Math.floor(ms / 3600000) * 3600000 + offH * 3600000;
  return { utcOffsetSec: offH * 3600, hourly: {
    time: [-1, 0, 1, 2].map(k => new Date(h0 + k * 3600000).toISOString().slice(0, 16)),
    temperature_2m: [temp, temp, temp, temp]
  } };
};
const evening = Date.UTC(2026, 11, 18, 17, 30);   // 19:30 EET

sent.length = 0;
stub.fc = fcAt(winter, -7);
await mod.runYardReminder(env, winter);
assert(sent.length === 1 && sent[0].chatId === '151' && sent[0].text.includes('Замер градусника')
  && sent[0].text.includes('мороз от -5°') && sent[0].text.includes('Высокий'),
  'frost at 07:30 Kyiv: the reminder goes to the admin', sent[0] && sent[0].text.split('\n')[1]);
stub.fc = fcAt(evening, -7);
await mod.runYardReminder(env, evening);
assert(sent.length === 2, 'frost at 19:30 Kyiv: reminder');
for (const [temp, want, name] of [[0, 0, 'no reminder at 0'], [-4.4, 0, 'no reminder at -4.4 (the widget shows -4)'],
  [-4.6, 1, 'reminder at -4.6 (the widget shows -5)'], [-5, 1, 'reminder at -5'], [-15, 1, 'reminder at -15']]) {
  const n = sent.length;
  stub.fc = fcAt(winter, temp);
  await mod.runYardReminder(env, winter);
  assert(sent.length - n === want, name);
}
let n0 = sent.length;
stub.fc = null;
await mod.runYardReminder(env, winter);
assert(sent.length === n0, 'no forecast: no reminder, no crash');
for (const ms of [Date.UTC(2026, 11, 18, 6, 0), Date.UTC(2026, 11, 18, 5, 0)]) {
  stub.fc = fcAt(ms, -7);
  await mod.runYardReminder(env, ms);
}
assert(sent.length === n0, 'frost at 08:00 or 07:00: no reminder, not the hour');
stub.fc = fcAt(summer, -7, 3);
await mod.runYardReminder(env, summer);
assert(sent.length === n0 + 1, 'summer time: 07:30 Kyiv is 04:30 UTC');
stub.fc = fcAt(winter, -7);
await mod.runYardReminder(env, winter + 40 * 1000);
assert(sent.length === n0 + 2, 'a cron tick a little late still counts');
kv.set('yard:off:151', '1');
await mod.runYardReminder(env, winter);
assert(sent.length === n0 + 2, '/yard off: no reminder in frost either');
kv.delete('yard:off:151');

// ---------- 5. Saving a reading ----------
const realFetch = globalThis.fetch;
const asked = [];
let failNext = 0;     // how many Nominatim calls fail before answers come
globalThis.fetch = async (url) => {
  asked.push(String(url));
  if (failNext > 0) { failNext--; return { ok: false, status: 429, json: async () => ({}) }; }
  const q = new URL(url).searchParams.get('q') || '';
  const hit = /выс|вис/i.test(q) ? [{ name: 'Высокий', lat: '49.8912', lon: '36.1294' }]
    : /буд/i.test(q) ? [{ name: 'Буды', lat: '49.8921', lon: '36.0241' }] : [];
  return { ok: true, json: async () => hit };
};
// A fixed clock (09:36 Kyiv): the expected numbers depend on the minute.
const realNow = Date.now;
Date.now = () => Date.UTC(2026, 11, 18, 7, 36);
const nowMs = Date.now();
const hourMs = Math.floor(nowMs / 3600000) * 3600000;
const iso = (ms) => new Date(ms + 7200000).toISOString().slice(0, 16);
stub.fc = { utcOffsetSec: 7200, hourly: { time: [iso(hourMs - 3600000), iso(hourMs), iso(hourMs + 3600000)], temperature_2m: [-4, -4, -3] } };
const stamp = (ms) => { const d = new Date(ms); return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes()].map(n => String(n).padStart(2, '0')).join(','); };
stub.reports = `34300,${stamp(hourMs - 2 * 3600000)},AAXX 18061 34300 41440 81803 11046 21054 30105 40292 53002 71022==\n`;

sent.length = 0;
failNext = 1;   // 18.12.2026: the first lookup failed and the bot said "not found"
await mod.handleYardReading(env, '151', { temps: [-3], place: null, hm: null });
let log = await mod.yardLoad(env, '151');
assert(log.length === 1 && log[0].tm === -3 && log[0].place === 'Высокий' && log[0].lat === 49.891 && log[0].st === '34300',
  'reading saved for the saved place, found by name in OpenStreetMap', JSON.stringify(log[0]));
assert(typeof log[0].fc === 'number' && log[0].fc <= -3 && log[0].fc >= -4, 'our forecast for that minute saved', String(log[0].fc));
assert(log[0].stT === null, 'no station report after the reading yet: station value left for later');
assert(/Наш прогноз на это время: -3,4°, у вас теплее на 0,4°/.test(sent[0].text), 'forecast line compares in words', sent[0].text.split('\n')[1]);
assert(sent[0].text.includes('Записал') && sent[0].text.includes('Наш прогноз') && sent[0].text.includes('последняя сводка')
  && sent[0].text.includes('-4,6') && sent[0].text.includes('Замеров: 1'), 'answer: saved, forecast, latest report, count', sent[0].text.replace(/\n/g, ' | '));
assert(asked.some(u => u.includes('nominatim.openstreetmap.org/search') && u.includes('bounded=1')), 'place looked up near the saved point');
const asksBefore = asked.length;
await mod.handleYardReading(env, '151', { temps: [-5, -4], place: null, hm: null });
assert(asked.filter(u => u.includes('nominatim')).length === asked.slice(0, asksBefore).filter(u => u.includes('nominatim')).length,
  'the place comes from KV the second time');
log = await mod.yardLoad(env, '151');
assert(log.length === 2 && log[1].tm === -4.5 && same(log[1].t, [-5, -4]), 'two thermometers: both kept and the mean used');

sent.length = 0;
await mod.handleYardReading(env, '151', { temps: [-3], place: 'нигдевка', hm: null });
log = await mod.yardLoad(env, '151');
assert(log.length === 2 && sent[0].text.includes('Не нашёл «Нигдевка»'), 'unknown place: nothing saved, asks again', sent[0].text);

// The usual place named in the reply (18.12.2026 "Высокий, 0") is the usual place.
const nomBefore = asked.filter(u => u.includes('nominatim')).length;
sent.length = 0;
await mod.handleYardReading(env, '151', { temps: [0], place: 'высокий', hm: null });
log = await mod.yardLoad(env, '151');
assert(log.length === 3 && log[2].place === 'Высокий' && log[2].tm === 0 && !log[2].approx
  && asked.filter(u => u.includes('nominatim')).length === nomBefore, 'the usual place by name: saved, no new lookup', sent[0].text.split('\n')[0]);
assert(sent[0].text.includes('Записал: <b>0°</b>'), 'zero shows as 0°');

// Another place, OpenStreetMap down twice: kept under the name given, said so.
failNext = 2;
sent.length = 0;
await mod.handleYardReading(env, '151', { temps: [-1], place: 'буды', hm: null });
log = await mod.yardLoad(env, '151');
assert(log.length === 4 && log[3].place === 'Буды' && log[3].approx === true && log[3].lat === 49.9
  && sent[0].text.includes('OpenStreetMap не ответил'), 'lookup down twice: reading kept for the saved point, said so', sent[0].text.split('\n')[1]);
failNext = 1;
await mod.handleYardReading(env, '151', { temps: [-1], place: 'буды', hm: null });
log = await mod.yardLoad(env, '151');
assert(log.length === 5 && log[4].place === 'Буды' && log[4].lat === 49.892 && !log[4].approx, 'lookup down once: the retry finds the place');
log.splice(2); await env.STATS.put('yard:151', JSON.stringify(log));

// ---------- 6. Summary ----------
// The station report after the readings has come: /yard fills the station values.
stub.reports += `34300,${stamp(hourMs + 3600000)},AAXX 18091 34300 41440 81803 11030 21054==\n`;
sent.length = 0;
await mod.handleYard(env, '151', '');
log = await mod.yardLoad(env, '151');
assert(log.every(r => typeof r.stT === 'number'), '/yard fills the station values that came later', log.map(r => r.stT).join(' '));
const txt = sent[0].text;
assert(txt.includes('Замеры градусника: 2') && txt.includes('Против станции 34300: <b>у вас холоднее на 0,5°</b>')
  && txt.includes('Против нашего прогноза') && txt.includes('утром холоднее на 0,5° (2)') && (txt.match(/станция /g) || []).length === 2, '/yard summary and rows', txt.replace(/\n/g, ' | '));
const sumSt = mod.yardSummary(log, 'stT');
assert(sumSt.all.n === 2 && Math.abs(sumSt.all.mean - ((-3 + 3.2) + (-4.5 + 3.2)) / 2) < 1e-9 && sumSt.pm === null,
  'mean of yard minus station, evening empty', String(sumSt.all.mean));
assert(txt.includes('вечером нет'), 'an empty evening says so');

sent.length = 0;
await mod.handleYard(env, '151', 'off');
assert(kv.get('yard:off:151') === '1' && sent[0].text.includes('выключены'), '/yard off');
await mod.handleYard(env, '151', 'on');
assert(!kv.has('yard:off:151') && sent[1].text.includes('07:30, 19:30, только в мороз от -5°'), '/yard on');

globalThis.fetch = realFetch;
Date.now = realNow;
console.log(failed === 0 ? '\nALL PASS' : `\nFAILED: ${failed}`);
process.exitCode = failed === 0 ? 0 : 1;
