// External imports
import { addDays, format, isValid, nextDay, subMonths } from 'date-fns';

// Internal imports
import { parseTime } from '../schedules';
import { getTz, tzAware } from '../shared';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH = `(${MONTHS.join('|')})[a-z]*`;
const DAY = String.raw`(\d{1,2})(?:st|nd|rd|th)?`;
const REST = String.raw`(?: (20\d{2}))?(?: (.+))?`;

const ISO = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[t ](.+))?$/;
const MONTH_FIRST = new RegExp(`^${MONTH} ${DAY}${REST}$`);
const DAY_FIRST = new RegExp(`^${DAY} ${MONTH}${REST}$`);
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const WEEKDAY = new RegExp(`^(${WEEKDAYS.join('|')})[a-z]*(?: (.+))?$`);
const ZONE = / ([a-z]{3,4}|gmt[-+]\d+(?::\d+)?)$/;

// Dates here are only days, so noon keeps them clear of clock changes
export const toDay = (local) => new Date(`${local.slice(0, 10)}T12:00`);
export const fromDay = (day) => format(day, 'yyyy-MM-dd');

// 'yyyy-MM-dd', or null for a day that doesn't exist, such as February 30
function makeDate(year, month, day) {
  const date = new Date(year, month - 1, day, 12);
  return isValid(date) && date.getMonth() === month - 1 && date.getDate() === Number(day) ? fromDay(date) : null;
}

// Without a year, the date still to come, unless it was in the last month
function comingDate(month, day, today) {
  const year = Number(today.slice(0, 4));
  const from = fromDay(subMonths(toDay(today), 1));
  return [year - 1, year, year + 1]
    .map((y) => makeDate(y, month, day))
    .find((date) => date > from) ?? null;
}

// Lower case without commas, single spaced
const tidy = (text) => text.toLowerCase().replaceAll(',', ' ').replace(/ at /, ' ').replace(/\s+/g, ' ').trim();

// The date that tidied text starts with, null for a day that doesn't exist, and the text
// after it; undefined when it doesn't start with a date. A weekday before a date is left
// out; one without is the next such day, today included, and is marked as isWeekday
function readDate(value, today) {
  let match = value.match(WEEKDAY);
  if (match) {
    const [, weekday, rest] = match;
    return (rest && readDate(rest, today)) || {
      date: fromDay(nextDay(addDays(toDay(today), -1), WEEKDAYS.indexOf(weekday))),
      rest,
      isWeekday: true,
    };
  }

  match = value.match(ISO);
  if (match) {
    return { date: makeDate(match[1], match[2], match[3]), rest: match[4] };
  }

  match = value.match(MONTH_FIRST) || value.match(DAY_FIRST);
  if (match) {
    const monthFirst = MONTHS.includes(match[1]);
    const month = MONTHS.indexOf(monthFirst ? match[1] : match[2]) + 1;
    const day = monthFirst ? match[2] : match[1];
    return { date: match[3] ? makeDate(match[3], month, day) : comingDate(month, day, today), rest: match[4] };
  }
}

// Typed date as 'YYYY-MM-DD'; '' when empty, null when it can't be read
export function parseDate(text, today) {
  const value = tidy(text);
  if (!value) { return ''; }
  const found = readDate(value, today);
  return found && !found.rest ? found.date : null;
}

// Typed date and time as a naive 'YYYY-MM-DDThh:mm': 'December 31, 2026, 5:30 PM PST',
// '31 dec 5p', '2026-12-31 17:30', 'fri 5p' for the next one, or a time alone for the same day.
// '' when empty, null when it can't be read
//   current: the naive value that supplies a missing date or time, or ''
//   now: the naive time now in the zone, for what current can't supply
//   timeZone: the zone the text is in; another zone's name after the time isn't read
//   zone: the zone name shown with the current value
export function parseDateTime(text, { current, now, timeZone, zone }) {
  let value = tidy(text);
  if (!value) { return ''; }

  const typedZone = value.match(ZONE)?.[1];
  const hasZone = typedZone && !MONTHS.includes(typedZone.slice(0, 3)) && typedZone !== 'noon';
  if (hasZone) { value = value.replace(ZONE, ''); }

  const found = readDate(value, now.slice(0, 10));
  const date = found ? found.date : (current || now).slice(0, 10);
  const time = found ? found.rest : value;
  if (!date) { return null; }

  // 24:00 could mean either midnight
  const hours = time ? !time.startsWith('24') && parseTime(time) : (current || now).slice(11);
  if (!hours) { return null; }

  let result = `${date}T${hours}`;
  // That time today has passed
  if (found?.isWeekday && result < now) { result = `${fromDay(addDays(toDay(date), 7))}T${hours}`; }
  if (hasZone && ![zone, getTz(tzAware(result, timeZone), timeZone)].some((name) => name?.toLowerCase() === typedZone)) {
    return null;
  }
  return result;
}
