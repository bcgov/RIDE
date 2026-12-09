// React
import { useEffect, useId, useRef, useState } from 'react';

// External imports
import { format } from 'date-fns';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faChevronDown, faCircleExclamation, faPlus } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import { DraggableRows } from '../shared';
import DateTimeField from './fields/DateTimeField';
import DayToggles from './fields/DayToggles';
import TimeField from './fields/TimeField';
import {
  DAYS, DAY_LONG, DAY_PRESETS, DAY_SHORT, MAX_SCHEDULES, newScheduleId,
  scheduleDays, scheduleHours, scheduleProblems, unusedDays,
} from './schedules';
import FormCard from '../../components/shared/FormCard';
import FormField from '../../components/shared/FormField';
import RadioTiles from '../../components/shared/RadioTiles';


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

  for (const day of DAYS) {
    if (schedule[day]) {
      if (short) {
        curr.push(DAY_SHORT[day]);
      } else {
        curr.push(DAY_LONG[day]);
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

const HOURS = [
  { value: 'all', label: '24 hours a day' },
  { value: 'set', label: 'Set hours' },
];

// Start and End dates; an empty End reads "Ongoing" and makes the event ongoing
function InEffect({ errors, event, dispatch }) {
  /* Setup */
  const { timing } = event;
  const timeZone = event.location.start.timezone;

  const startId = useId();
  const endId = useId();
  const ongoingId = useId();

  /* Rendering */
  // Main Component
  return (
    <FormCard title="In effect" className="event-in-effect-card" bodyClassName="event-in-effect-body">
      <FormField label="Start date" htmlFor={startId} error={errors.startTime}>
        {({ describedBy }) => (
          <DateTimeField
            id={startId}
            label="Start date"
            value={timing.startTime}
            timeZone={timeZone}
            describedBy={describedBy}
            invalid={!!errors.startTime}
            onChange={(value) => dispatch({ type: 'set', value: { startTime: value, section: 'timing' } })} />
        )}
      </FormField>

      <FormField label="End date" htmlFor={endId} error={errors.inEffect}>
        {({ describedBy }) => <>
          <DateTimeField
            id={endId}
            label="End date"
            placeholder="Ongoing"
            value={timing.endTime}
            timeZone={timeZone}
            describedBy={[ongoingId, describedBy].filter(Boolean).join(' ')}
            invalid={!!errors.inEffect}
            onChange={(value) => dispatch({
              type: 'set',
              value: { endTime: value, ongoing: !value, section: 'timing' },
            })} />

          {/* The "Ongoing" placeholder is hidden from screen readers, so say it here */}
          <span id={ongoingId} hidden>Leave empty for an ongoing event</span>
        </>}
      </FormField>
    </FormCard>
  );
}

// The open schedule's editor: days, hours, then Remove schedule and Done
// Props:
//   bad: { startTime, endTime } text that couldn't be read
//   firstDayRef, beginsRef: refs the card focuses
//   onHours: called with 'all' or 'set'
function ScheduleEditor(props) {
  /* Setup */
  // Props
  const {
    id, schedule, index, problem, bad, dispatch, setBadTime, firstDayRef, beginsRef,
    onHours, onRemove, onDone,
  } = props;

  const beginsId = useId();
  const endsId = useId();
  const errorId = useId();

  const { startTime, endTime } = schedule;
  const nextDay = !!(startTime && endTime && endTime < startTime);

  /* Handlers */
  const setTime = (field) => (value) => dispatch({ type: 'set schedule', index, value: { [field]: value } });

  /* Rendering */
  // Sub components
  const timeField = (field, label, fieldId, ref) => (
    <FormField label={label} htmlFor={fieldId}>
      {({ describedBy }) => (
        <TimeField
          id={fieldId}
          inputRef={ref}
          value={schedule[field]}
          badText={bad[field]}
          invalid={bad[field] != null}
          describedBy={bad[field] != null && problem.message ? errorId : describedBy}
          onChange={setTime(field)}
          onBadText={(text) => setBadTime(schedule.id, field, text)} />
      )}
    </FormField>
  );

  // Main Component
  return (
    <div
      id={id}
      className="event-schedule-editor"
      role="group"
      aria-label={`Schedule ${index + 1}`}
      aria-describedby={problem.message ? errorId : undefined}>
      <FormField
        label="Days"
        aside={
          <span className="event-schedule-presets">
            {Object.entries(DAY_PRESETS).map(([name, days]) => (
              <button
                key={name}
                type="button"
                className="event-text-link"
                onClick={() => dispatch({ type: 'set days', index, days })}>
                {name}
              </button>
            ))}
          </span>
        }>
        {({ labelId }) => (
          <DayToggles
            value={schedule}
            clash={problem.days}
            labelledBy={labelId}
            firstRef={firstDayRef}
            onToggle={(day, on) => dispatch({ type: 'toggle days', index, days: day, value: on })} />
        )}
      </FormField>

      <FormField label="Hours">
        {({ labelId }) => (
          <RadioTiles
            aria-labelledby={labelId}
            options={HOURS}
            value={schedule.allDay ? 'all' : 'set'}
            onChange={onHours} />
        )}
      </FormField>

      { !schedule.allDay && <>
        <div className="event-schedule-times">
          {timeField('startTime', 'Begins', beginsId, beginsRef)}
          {timeField('endTime', 'Ends', endsId)}
        </div>

        { nextDay &&
          <p className="ride-field-message event-schedule-next-day">Ends the next day</p>
        }
      </>}

      { problem.message &&
        <p id={errorId} className="ride-field-message ride-field-error">
          <FontAwesomeIcon icon={faCircleExclamation} aria-hidden="true" />
          {problem.message}
        </p>
      }

      <div className="event-schedule-actions">
        <button type="button" className="event-text-link danger" onClick={onRemove}>Remove schedule</button>
        <button type="button" className="event-text-link" onClick={onDone}>Done</button>
      </div>
    </div>
  );
}

// Accordion of schedule lines, one open at a time; each line can be reordered by its grip
// Props:
//   badTimes: { [schedule id]: { startTime, endTime } } typed text that couldn't be read
//   setBadTime: (schedule id, field, text) keeps or (text null) drops that text;
//     with no field it drops both
function Schedules({ errors, event, dispatch, badTimes, setBadTime }) {
  /* Setup */
  const { schedules } = event.timing;

  const baseId = useId();

  // Refs
  // Summary buttons by schedule id, to return focus to
  const summaryRef = useRef({});
  const addRef = useRef();
  const firstDayRef = useRef();
  const beginsRef = useRef();
  const focusNextRef = useRef(null);

  // States
  const [openId, setOpenId] = useState(null);

  const problems = scheduleProblems(schedules, Object.keys(badTimes));
  // After a blocked submit, mark lines still wrong so the form scrolls to them
  const submitted = !!errors.schedules;

  // Effects
  // Focus moves once the line it goes to has rendered
  useEffect(() => {
    const target = focusNextRef.current;
    focusNextRef.current = null;
    if (target === 'day') {
      firstDayRef.current?.focus();
    } else if (target === 'begins') {
      beginsRef.current?.focus();
      beginsRef.current?.select();
    } else if (target === 'add') {
      addRef.current?.focus();
    }
  });

  /* Handlers */
  const close = (id) => {
    setOpenId(null);
    summaryRef.current[id]?.focus();
  };

  // A new line takes the days no other schedule uses
  const add = () => {
    const id = newScheduleId();
    dispatch({ type: 'add schedule', id, days: unusedDays(schedules) });
    setOpenId(id);
    focusNextRef.current = 'day';
  };

  const remove = (id) => {
    dispatch({ type: 'remove schedule', id });
    setBadTime(id);
    setOpenId(null);
    focusNextRef.current = 'add';
  };

  // Set hours starts at 9:00 AM - 5:00 PM, with Begins selected to type over
  const setHours = (schedule, index, hours) => {
    if (hours === 'all') {
      dispatch({ type: 'set schedule', index, value: { allDay: true } });
      setBadTime(schedule.id);
      return;
    }

    const value = { allDay: false };
    if (!schedule.startTime) {
      value.startTime = '09:00';
      value.endTime = '17:00';
    }
    dispatch({ type: 'set schedule', index, value });
    focusNextRef.current = 'begins';
  };

  /* Rendering */
  // Sub components
  const renderLine = ({ item: schedule, index, grip }) => {
    const open = openId === schedule.id;
    const problem = problems[index];
    const editorId = `${baseId}-editor-${index}`;

    return (
      <div
        className={`event-schedule-line ${open ? 'open' : ''}`}
        data-invalid={submitted && problem.message ? '' : undefined}
        onKeyDown={(e) => {
          // Escape closes the open line, not the panel; a keyboard drag keeps its own
          if (!open || e.key !== 'Escape' || e.target.closest('.event-row-grip')) { return; }
          e.preventDefault();
          e.stopPropagation();
          close(schedule.id);
        }}>
        <div className="event-schedule-head">
          {grip}

          <button
            ref={(el) => { summaryRef.current[schedule.id] = el; }}
            type="button"
            className="event-schedule-summary"
            aria-expanded={open}
            aria-controls={open ? editorId : undefined}
            onClick={() => (open ? close(schedule.id) : setOpenId(schedule.id))}>
            <span className="event-schedule-text">
              <span className="event-schedule-days">{scheduleDays(schedule)}</span>

              { problem.message && !open
                ? <span className="event-schedule-hours bad">
                    <FontAwesomeIcon icon={faCircleExclamation} aria-hidden="true" />
                    {problem.message}
                  </span>

                : <span className="event-schedule-hours">{scheduleHours(schedule)}</span>
              }
            </span>

            <FontAwesomeIcon icon={faChevronDown} className="event-schedule-chevron" aria-hidden="true" />
          </button>
        </div>

        { open &&
          <ScheduleEditor
            id={editorId}
            schedule={schedule}
            index={index}
            problem={problem}
            bad={badTimes[schedule.id] || {}}
            dispatch={dispatch}
            setBadTime={setBadTime}
            firstDayRef={firstDayRef}
            beginsRef={beginsRef}
            onHours={(hours) => setHours(schedule, index, hours)}
            onRemove={() => remove(schedule.id)}
            onDone={() => close(schedule.id)} />
        }
      </div>
    );
  };

  let hint = '';
  if (schedules.length >= MAX_SCHEDULES) {
    hint = `Up to ${MAX_SCHEDULES} schedules`;
  } else if (!schedules.length) {
    hint = 'No schedule: in effect all day, every day.';
  }

  // Main Component
  return (
    <FormCard title="Schedule" className="event-schedule-card">
      { schedules.length > 0 &&
        <DraggableRows
          label="Schedules"
          rowName="schedule"
          limit={MAX_SCHEDULES}
          items={schedules}
          dispatch={dispatch}
          section="timing.schedules"
          noX={true}
          noBlank={true}
          renderRow={renderLine}
          className="event-schedule-lines" />
      }

      <div className="event-schedule-foot">
        <button
          ref={addRef}
          type="button"
          className="event-text-link"
          disabled={schedules.length >= MAX_SCHEDULES}
          onClick={add}>
          <FontAwesomeIcon icon={faPlus} aria-hidden="true" />
          Add schedule
        </button>

        { hint && <p className="event-schedule-hint">{hint}</p> }
      </div>
    </FormCard>
  );
}

// In effect and Schedule cards for planned events
export default function Scheduled(props) {
  return <>
    <InEffect {...props} />
    <Schedules {...props} />
  </>;
}
