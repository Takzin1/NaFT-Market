/**
 * Business-day calendar and value-date rules for simulated yen payouts (pure; no clock, no I/O
 * after load). The calendar is versioned offline data (config/calendars/*.json) identified by
 * id, version and content hash; it is never fetched from an external API.
 *
 * Dates outside the calendar's validity fail closed (CALENDAR_OUT_OF_RANGE) instead of
 * guessing. Times are converted with the calendar's fixed UTC offset (Japan has no DST).
 */
import {readFileSync} from 'node:fs';
import {fail} from '../shared/errors.mjs';
import {hashObject, deepFreeze} from '../shared/canonical.mjs';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86400000;
const WEEKDAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

export function loadCalendar(json) {
  if (!json || json.schema !== 'nftm-business-calendar/1') fail('INVALID_CALENDAR', 500);
  if (typeof json.calendar_id !== 'string' || typeof json.version !== 'string' || !DATE.test(json.valid_from) || !DATE.test(json.valid_to)) fail('INVALID_CALENDAR', 500);
  if (!Number.isSafeInteger(json.utc_offset_minutes) || !Array.isArray(json.weekend) || !Array.isArray(json.non_business_days)) fail('INVALID_CALENDAR', 500);
  const holidays = new Map();
  for (const d of json.non_business_days) {
    if (!d || !DATE.test(d.date) || d.date < json.valid_from || d.date > json.valid_to || holidays.has(d.date)) fail('INVALID_CALENDAR_DATE', 500);
    holidays.set(d.date, d.label);
  }
  return deepFreeze({calendar_id: json.calendar_id, version: json.version, hash: hashObject(json), synthetic: json.synthetic === true, verification: json.verification,
    offset_ms: json.utc_offset_minutes * 60000, weekend: json.weekend.slice(), valid_from: json.valid_from, valid_to: json.valid_to, holidays});
}
export const DEFAULT_CALENDAR = loadCalendar(JSON.parse(readFileSync(new URL('../../config/calendars/jp-business-days.synthetic.v1.json', import.meta.url), 'utf8')));

/** Local calendar date and minute of day at `ms` (epoch milliseconds). */
export function localParts(cal, ms) {
  if (!Number.isSafeInteger(ms)) fail('INTERNAL_TIME', 500);
  const local = new Date(ms + cal.offset_ms);
  return {date: local.toISOString().slice(0, 10), minutes: local.getUTCHours() * 60 + local.getUTCMinutes()};
}
function shift(date, days) { return new Date(Date.parse(date + 'T00:00:00Z') + days * DAY_MS).toISOString().slice(0, 10); }
function inRange(cal, date) { if (date < cal.valid_from || date > cal.valid_to) fail('CALENDAR_OUT_OF_RANGE', 409); }

export function isBusinessDay(cal, date) {
  inRange(cal, date);
  const wd = WEEKDAYS[new Date(date + 'T00:00:00Z').getUTCDay()];
  return !cal.weekend.includes(wd) && !cal.holidays.has(date);
}
export function nextBusinessDay(cal, date) {
  let d = shift(date, 1);
  while (!isBusinessDay(cal, d)) d = shift(d, 1);
  return d;
}
export function parseCutoff(text) {
  const m = /^([01][0-9]|2[0-3]):([0-5][0-9])$/.exec(text || '');
  if (!m) fail('INVALID_CUTOFF', 500);
  return Number(m[1]) * 60 + Number(m[2]);
}
/**
 * Value date of an instruction made at `nowMs`.
 *   IMMEDIATE : the local date (internal ledgers that run every day)
 *   T0 / T1   : the first business day on which the instruction is before the cutoff, plus
 *               zero or one further business day.
 */
export function valueDate(cal, {nowMs, rule, cutoff}) {
  const {date, minutes} = localParts(cal, nowMs);
  if (rule === 'IMMEDIATE') { inRange(cal, date); return date; }
  if (rule !== 'T0' && rule !== 'T1') fail('INVALID_VALUE_DATE_RULE', 400);
  const base = isBusinessDay(cal, date) && minutes < parseCutoff(cutoff) ? date : nextBusinessDay(cal, date);
  return rule === 'T0' ? base : nextBusinessDay(cal, base);
}
export function calendarView(cal, {from, days = 14} = {}) {
  const start = from || cal.valid_from, out = [];
  for (let i = 0, d = start; i < Math.min(Math.max(days, 1), 62) && d <= cal.valid_to; i++, d = shift(d, 1)) out.push({date: d, business_day: isBusinessDay(cal, d), label: cal.holidays.get(d) || null});
  return {calendar_id: cal.calendar_id, version: cal.version, hash: cal.hash, synthetic: cal.synthetic, verification: cal.verification, valid_from: cal.valid_from, valid_to: cal.valid_to, days: out};
}
