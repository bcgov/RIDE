import { useEffect, useState } from 'react';

import { format } from 'date-fns';

import Tooltip from '../Tooltip';
import { DraggableRows } from '../shared';

import { getTz, tzAware, tzUnaware } from './shared';


const days_of_the_week = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const DAY_NAMES = {
  mon: 'Monday',
  tue: 'Tuesday',
  wed: 'Wednesday',
  thu: 'Thursday',
  fri: 'Friday',
  sat: 'Saturday',
  sun: 'Sunday',
};

const SHORT_DAY_NAMES = {
  mon: 'Mon',
  tue: 'Tue',
  wed: 'Wed',
  thu: 'Thu',
  fri: 'Fri',
  sat: 'Sat',
  sun: 'Sun',
};

function getDate(time) {
  if (!time) { return null; }
  time = time.split(':');
  const date = new Date();
  date.setHours(parseInt(time[0]));
  date.setMinutes(parseInt(time[1]));
  return date;
}

function printTime(time) {
  if (!time) { return; }
  return format(time, 'h:mm b');
}

export function desc(schedule, short=false) {
  const all = [];
  let curr = [];
  all.push(curr);

  for (const day of days_of_the_week) {
    if (schedule[day]) {
      if (short) {
        curr.push(SHORT_DAY_NAMES[day]);
      } else {
        curr.push(DAY_NAMES[day]);
      }
    } else {
      curr = [];
      all.push(curr);
    }
  }

  const names = all.reduce((acc, curr) => {
    if (curr.length > 0) {
      if (curr.length === 7) {
        acc.push(schedule.allDay ? 'every day' : 'Every day');
      } else if (curr.length > 2) {
        acc.push(`${curr[0]} to ${curr.pop()}`);
      } else {
        for (const item of curr) { acc.push(item); }
      }
    }
    return acc;
  }, [])

  let final = names.join(', ');

  if (schedule.allDay) {
    final = `All day${final ? ` ${final}` : ''}`;
  } else {
    const start = getDate(schedule.startTime);
    const end = getDate(schedule.endTime);
    if (start) {
      if (end) {
        let timeDescription = `${printTime(start)} to ${printTime(end)}`;
        if (end < start) { timeDescription += ' next day'}
        final = final ? `${final}, ${timeDescription}` : timeDescription;
      } else {
        final = final ? `${final}, from ${printTime(start)}` : `from ${printTime(start)}`;
      }
    } else if (end) {
      final = final ? `${final}, until ${printTime(end)}` : `until ${printTime(end)}`;
    }
  }
  return (final.length > 40 && !short) ? desc(schedule, true) : final ;
}

function Schedule({ id, item, dispatch, index, errors }) {
  const hasErrors = !!(errors || item.error);
  const error = item?.error || errors?.item;
  return <>
    <div className="row">
      <span className={`row-title ${hasErrors && 'errors'}`}><strong>{desc(item)}</strong></span>
      <button
        type='button'
        onClick={(e) => {
          dispatch({ 'type': 'remove schedule', id });
        }}
      >
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 640" width="20" height="20" fill="currentColor"><path d="M262.2 48C248.9 48 236.9 56.3 232.2 68.8L216 112L120 112C106.7 112 96 122.7 96 136C96 149.3 106.7 160 120 160L520 160C533.3 160 544 149.3 544 136C544 122.7 533.3 112 520 112L424 112L407.8 68.8C403.1 56.3 391.2 48 377.8 48L262.2 48zM128 208L128 512C128 547.3 156.7 576 192 576L448 576C483.3 576 512 547.3 512 512L512 208L464 208L464 512C464 520.8 456.8 528 448 528L192 528C183.2 528 176 520.8 176 512L176 208L128 208zM288 280C288 266.7 277.3 256 264 256C250.7 256 240 266.7 240 280L240 456C240 469.3 250.7 480 264 480C277.3 480 288 469.3 288 456L288 280zM400 280C400 266.7 389.3 256 376 256C362.7 256 352 266.7 352 280L352 456C352 469.3 362.7 480 376 480C389.3 480 400 469.3 400 456L400 280z"/></svg>
      </button>
    </div>
    <div className="input">
      <label className={error ? 'error' : undefined}>
        Days affected
        { error && <span className="error-message">{error}</span>}

      </label>
      <div className="row">
        { days_of_the_week.map((day) => (
          <button
            className={`day ${item[day] && 'checked'}`}
            key={day}
            onClick={(e) => { e.preventDefault();
              dispatch({ type: 'toggle days', index: index, days: day, value: !item[day] });
            }}
          >{day[0].toUpperCase() + day.slice(1)}</button>
        ))}
      </div>

      <div>
        <button
          className="shortcut"
          onClick={(e) => {
            e.preventDefault();
            dispatch({ type: 'set days', index, days: ['mon', 'tue', 'wed', 'thu', 'fri'] });
          }}
        >Weekdays</button>

        <button
          className="shortcut"
          onClick={(e) => {
            e.preventDefault();
            dispatch({ type: 'set days', index, days: ['sat', 'sun'] });
          }}
        >Weekends</button>
      </div>
    </div>

    <div className="">
      <input
        type="checkbox"
        defaultChecked={item.allDay}
        onChange={(e) => dispatch({ type: 'set schedule', index, value: { allDay: e.target.checked } })}
      />&nbsp;<label>24 hours a day</label>
    </div>

    { !item.allDay &&
      <div className="row">
        <div className="input">
          <label className={errors?.startTime ? 'error' : undefined}>
            Start Time
            <span className="error-message">{errors?.startTime}</span>
          </label>
          <input
            type="time"
            defaultValue={item.startTime}
            onBlur={(e) => dispatch({ type: 'set schedule', index, value: { startTime: e.target.value }})}
          />
        </div>

        <div className="input">
          <label className={errors?.endTime ? 'error' : undefined}>
            End Time
            <span className="error-message">{errors?.endTime}</span>
          </label>
          <input
            type="time"
            defaultValue={item.endTime}
            onBlur={(e) => dispatch({ type: 'set schedule', index, value: { endTime: e.target.value }})}
          />
        </div>
      </div>
    }
  </>;
}

export default function Scheduled({ errors, event, dispatch }) {

  const timezone = event.location.start.timezone;

  const [ start, setStart ] = useState(tzUnaware(event.timing.startTime, timezone));
  const [ end, setEnd ] = useState(tzUnaware(event.timing.endTime, timezone));

  const hasErrors = errors.inEffect || errors.startTime || errors.endTime;

  useEffect(() => {
    setStart(tzUnaware(event.timing.startTime, timezone));
    setEnd(tzUnaware(event.timing.endTime, timezone));
  }, [event])

  return <div>
    <div className={`subtitle ${hasErrors && 'error'}`}>
      <p>
        <strong>In Effect</strong>
        <span className="error-message">{errors.inEffect}</span>
      </p>
    </div>

    <div className="">
      <input
        type="checkbox"
        defaultChecked={event.timing.ongoing}
        onChange={(e) => dispatch({ type: 'set', value: [{ section: 'timing', ongoing: e.target.checked }] })}
      /> Ongoing
    </div>

    <div className="row">
      <div className="input" style={{width: 'calc(50% - 0.25rem)'}}>
        <label className={errors?.startTime ? 'error' : undefined}>
          Start Date
          <span className="error-message">{errors.startTime}</span>
        </label>

        <input
          type="datetime-local"
          className='with-timezone'
          data-tz={getTz(event.timing.startTime, timezone)}
          value={start}
          onChange={(e) => setStart(e.target.value)}
          onBlur={(e) => dispatch({
            type: 'set',
            value: [{
              startTime: tzAware(e.target.value, timezone),
              section: 'timing'
            }]
          })}
        />
      </div>

      <div className="input" style={{ visibility: event.timing.ongoing ? 'hidden' : 'visible', width: 'calc(50% - 0.25rem)' }}>
        <label className={errors?.endTime ? 'error' : undefined}>
          End Date
          <span className="error-message">{errors.endTime}</span>
        </label>

        <input
          type="datetime-local"
          className='with-timezone'
          data-tz={getTz(event.timing.endTime, timezone)}
          value={end}
          onChange={(e) => setEnd(e.target.value)}
          onBlur={(e) => dispatch({
            type: 'set',
            value: [{ endTime: tzAware(e.target.value, timezone), section: 'timing' }]
          })}
        />
      </div>
    </div>

    <div className={`title ${errors['Schedules'] ? 'error' : ''}`}>
      <p>
        <strong>Schedules</strong>
        <span className="error-message">{errors['Schedules']}</span>
      </p>
    </div>

    <DraggableRows
      label="Schedules"
      rowName="schedule"
      itemsSource={[]}
      items={event.timing.schedules}
      Child={Schedule}
      childErrors={errors.schedules}
      dispatch={dispatch}
      section={'timing.schedules'}
      noX={true}
      noBlank={true}
    />
    { event.timing.schedules.length < 7 &&
      <button
        type="button"
        onClick={() => {
          dispatch({ type: 'add schedule', currentLength: event.timing.schedules.length });
        }}
      >
        <svg xmlns="http://www.w3.org/2000/svg" style={{ cursor: 'pointer', verticalAlign: 'middle', marginBottom: '3px' }} viewBox="0 0 640 640" width="16" height="16" fill="currentColor"><path d="M352 128C352 110.3 337.7 96 320 96C302.3 96 288 110.3 288 128L288 288L128 288C110.3 288 96 302.3 96 320C96 337.7 110.3 352 128 352L288 352L288 512C288 529.7 302.3 544 320 544C337.7 544 352 529.7 352 512L352 352L512 352C529.7 352 544 337.7 544 320C544 302.3 529.7 288 512 288L352 288L352 128z"/></svg>
        &nbsp;Add schedule
      </button>
    }
  </div>;
}
