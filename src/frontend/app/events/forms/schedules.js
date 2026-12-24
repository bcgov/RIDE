/* Schedules on planned events: { id, type, allDay, startTime, endTime, mon … sun }.
 * Times are 24-hour 'HH:MM' strings, or null when not set, as the server and
 * Open511 read them.
 */

export const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

export const DAY_LONG = {
  mon: 'Monday',
  tue: 'Tuesday',
  wed: 'Wednesday',
  thu: 'Thursday',
  fri: 'Friday',
  sat: 'Saturday',
  sun: 'Sunday',
};

export const DAY_SHORT = {
  mon: 'Mon',
  tue: 'Tue',
  wed: 'Wed',
  thu: 'Thu',
  fri: 'Fri',
  sat: 'Sat',
  sun: 'Sun',
};

export const DAY_PRESETS = {
  Weekdays: ['mon', 'tue', 'wed', 'thu', 'fri'],
  Weekends: ['sat', 'sun'],
};

export const MAX_SCHEDULES = 7;

// SonarQube exemption from javascript:S2245 (weak encryption) because random()
// not used for security purposes (id is used for React keys)
export const newScheduleId = () => Math.random().toString(36).substr(2, 9); // NOSONAR

const MINUTES_PER_DAY = 1440;
const MINUTES_PER_WEEK = MINUTES_PER_DAY * 7;

const pad = (n) => String(n).padStart(2, '0');

const toMinutes = (time) => {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
};

// '17:30' as '5:30 PM'; '' when empty
export function formatTime(time) {
  if (!time) { return ''; }
  const [hours, minutes] = time.split(':').map(Number);
  return `${hours % 12 || 12}:${pad(minutes)} ${hours < 12 ? 'AM' : 'PM'}`;
}

// '17:30' as '5:30pm', for the preview line and the road condition panel; '' when empty
export function formatClock(time) {
  return formatTime(time).replace(' ', '').toLowerCase();
}

// Typed time: '7a', '930', '1730', '5p', '5:30 p.m.', 'noon' as 'HH:MM';
// '' when empty, null when it can't be read
export function parseTime(text) {
  const value = (text || '').trim().toLowerCase().replace(/[\s.]/g, '');
  if (!value) { return ''; }
  if (value === 'noon') { return '12:00'; }
  if (value === 'midnight') { return '00:00'; }

  const match = value.match(/^(\d{1,2})(?::?(\d{2}))?(am?|pm?)?$/);
  if (!match) { return null; }

  let hours = Number(match[1]);
  const minutes = Number(match[2] || 0);
  const meridiem = match[3]?.[0];

  if (minutes > 59 || hours > 24 || (meridiem && (hours < 1 || hours > 12)) || (hours === 24 && minutes)) {
    return null;
  }
  if (meridiem === 'p' && hours < 12) { hours += 12; }
  if (meridiem === 'a' && hours === 12) { hours = 0; }

  return `${pad(hours % 24)}:${pad(minutes)}`;
}

// Summary line: 'Monday to Friday', 'Saturday and Sunday', 'Every day'
export function scheduleDays(schedule) {
  if (DAYS.every((day) => schedule[day])) { return 'Every day'; }

  const runs = [];
  let run = null;
  DAYS.forEach((day, i) => {
    if (!schedule[day]) {
      run = null;
    } else if (run) {
      run[1] = i;
    } else {
      run = [i, i];
      runs.push(run);
    }
  });

  const names = runs.map(([first, last]) => {
    if (first === last) { return DAY_LONG[DAYS[first]]; }
    return `${DAY_LONG[DAYS[first]]} ${last - first === 1 ? 'and' : 'to'} ${DAY_LONG[DAYS[last]]}`;
  });
  return names.join(', ') || 'No days selected';
}

// Under the days: '24 hours a day', '9:00 AM – 5:00 PM', '10:00 PM – 6:00 AM next day'
export function scheduleHours(schedule) {
  const { allDay, startTime, endTime } = schedule;
  if (allDay) { return '24 hours a day'; }
  if (!startTime || !endTime) { return 'Hours not set'; }
  return `${formatTime(startTime)} – ${formatTime(endTime)}${endTime <= startTime ? ' next day' : ''}`;
}

// Preview line: 'Monday to Friday, 24 hours a day', 'Saturday and Sunday, from 9:00am to 5:00pm'
export function scheduleTitle(schedule) {
  const { allDay, startTime, endTime } = schedule;
  const days = scheduleDays(schedule);

  let time = '';
  if (allDay) {
    time = '24 hours a day';
  } else if (startTime && endTime) {
    time = `from ${formatClock(startTime)} to ${formatClock(endTime)}${endTime < startTime ? ' next day' : ''}`;
  } else if (startTime) {
    time = `from ${formatClock(startTime)}`;
  } else if (endTime) {
    time = `until ${formatClock(endTime)}`;
  }

  return time ? `${days}, ${time}` : days;
}

// Minutes of the week (0 to 10080) a schedule covers, as [start, end, day index]:
// overnight hours spill into the next day, and Sunday's spill wraps to Monday
export function scheduleSpans(schedule) {
  const spans = [];

  DAYS.forEach((day, i) => {
    if (!schedule[day]) { return; }

    let start = 0;
    let end = MINUTES_PER_DAY;
    if (!schedule.allDay) {
      if (!schedule.startTime || !schedule.endTime) { return; }
      start = toMinutes(schedule.startTime);
      end = toMinutes(schedule.endTime);
      if (end <= start) { end += MINUTES_PER_DAY; }
    }

    start += i * MINUTES_PER_DAY;
    end += i * MINUTES_PER_DAY;
    if (end > MINUTES_PER_WEEK) {
      spans.push([start, MINUTES_PER_WEEK, i], [0, end - MINUTES_PER_WEEK, i]);
    } else {
      spans.push([start, end, i]);
    }
  });

  return spans;
}

// What is wrong with each schedule, by index: { message, days }, where days are
// the day keys that overlap another schedule. message is '' when it is fine.
// unreadable: ids of schedules with a typed time that can't be read
export function scheduleProblems(schedules, unreadable = []) {
  // Checks on each schedule alone; only schedules that pass them are checked for overlaps
  const messages = schedules.map((schedule) => {
    const { allDay, startTime, endTime } = schedule;

    if (!allDay && unreadable.includes(String(schedule.id))) {
      return 'Enter a time like 9:00 AM, 930 or 5p';
    }
    if (!DAYS.some((day) => schedule[day])) {
      return 'Select at least one day';
    }
    if (!allDay && (!startTime || !endTime)) {
      return 'Set when it begins and ends';
    }
    if (!allDay && startTime === endTime) {
      return 'Begins and ends can’t be the same time';
    }
    return '';
  });
  const spans = schedules.map((schedule, si) => (messages[si] ? [] : scheduleSpans(schedule)));

  return schedules.map((schedule, si) => {
    if (messages[si]) {
      return { message: messages[si], days: [] };
    }

    const days = new Set();
    const others = new Set();
    spans[si].forEach(([start, end, day]) => {
      spans.forEach((otherSpans, j) => {
        if (j === si) { return; }
        otherSpans.forEach(([otherStart, otherEnd]) => {
          if (start < otherEnd && otherStart < end) {
            days.add(day);
            others.add(j);
          }
        });
      });
    });

    if (!days.size) { return { message: '', days: [] }; }

    const dayList = [...days].sort((a, b) => a - b);
    const otherList = [...others].sort((a, b) => a - b);
    return {
      message: `Overlaps schedule ${otherList.map((j) => j + 1).join(', ')} on ${dayList.map((d) => DAY_LONG[DAYS[d]]).join(', ')}`,
      days: dayList.map((d) => DAYS[d]),
    };
  });
}

// Days no schedule uses yet, for a new schedule
export function unusedDays(schedules) {
  return DAYS.filter((day) => !schedules.some((schedule) => schedule[day]));
}
