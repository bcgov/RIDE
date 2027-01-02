// React
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

// External imports
import {
  addDays, addMonths, addYears, eachDayOfInterval, endOfMonth, endOfWeek, format, isSameMonth, startOfMonth, startOfWeek,
} from 'date-fns';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faChevronLeft, faChevronRight, faCircleCheck } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import { formatTime, parseTime } from '../schedules';
import { fromDay, toDay } from './dateTimeText';

// Styling
import './DateTimePopover.scss';

const WEEK = { weekStartsOn: 1 };
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

const GAP = 4;
const EDGE = 8;
const TALLEST = 390; // with six weeks, so changing months doesn't flip it over the field

// Days the keys move by in the calendar
const KEYS = {
  ArrowLeft: (day) => addDays(day, -1),
  ArrowRight: (day) => addDays(day, 1),
  ArrowUp: (day) => addDays(day, -7),
  ArrowDown: (day) => addDays(day, 7),
  Home: (day) => startOfWeek(day, WEEK),
  End: (day) => endOfWeek(day, WEEK),
  PageUp: (day, shift) => (shift ? addYears(day, -1) : addMonths(day, -1)),
  PageDown: (day, shift) => (shift ? addYears(day, 1) : addMonths(day, 1)),
};

// Below the field, or above it when there is no room; always inside the window
function place(popover, anchor) {
  const box = anchor.getBoundingClientRect();
  const width = popover.offsetWidth;
  const below = box.bottom + GAP;
  const fitsBelow = below + TALLEST <= window.innerHeight;
  const fitsAbove = box.top - GAP - TALLEST >= 0;

  popover.style.left = `${Math.max(EDGE, Math.min(box.left, window.innerWidth - width - EDGE))}px`;
  if (!fitsBelow && fitsAbove) {
    popover.style.top = 'auto';
    popover.style.bottom = `${Math.max(EDGE, window.innerHeight - box.top + GAP)}px`;
  } else {
    popover.style.top = `${Math.max(EDGE, Math.min(below, window.innerHeight - TALLEST - EDGE))}px`;
    popover.style.bottom = 'auto';
  }
}

// Calendar and time that open from a DateTimeField or DateField, which holds the value.
// https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/examples/datepicker-dialog/
// Props:
//   id, label
//   anchorRef: ref to the box it opens under
//   value, now: naive 'YYYY-MM-DDThh:mm' in the event's time zone, or only the date;
//     value can be ''
//   zone: name of the time zone, shown after the time
//   focusDay: moves the focus to the calendar's current day
//   onPick: called with 'YYYY-MM-DD'
//   typedTime: text being typed as the time, or null to show the value's
//   onTypeTime, onTimeBlur: left out for a calendar without the time
//   onConfirm: the check button, or Enter in the time
export default function DateTimePopover(props) {
  /* Setup */
  // Props
  const {
    id, label, anchorRef, value, now, zone, focusDay, onPick, typedTime = null, onTypeTime, onTimeBlur, onConfirm,
  } = props;

  const baseId = useId();
  const selected = value.slice(0, 10);
  const today = now.slice(0, 10);
  const badTime = typedTime !== null && parseTime(typedTime) === null;

  // Refs
  const ref = useRef();
  const dayRef = useRef();
  const moveFocusRef = useRef(false);

  // States
  const [current, setCurrent] = useState(selected || today); // the day the keys start from
  const [synced, setSynced] = useState(selected);
  const [timeTouched, setTimeTouched] = useState(false); // the time has been left once

  // Follow the date as it is typed or picked
  if (synced !== selected) {
    setSynced(selected);
    if (selected) { setCurrent(selected); }
  }

  const currentDay = toDay(current);
  const days = eachDayOfInterval({
    start: startOfWeek(startOfMonth(currentDay), WEEK),
    end: endOfWeek(endOfMonth(currentDay), WEEK),
  });
  const weeks = [];
  for (let i = 0; i < days.length; i += 7) { weeks.push(days.slice(i, i + 7)); }

  // Effects
  // In the top layer, as the form's panel would clip it
  useLayoutEffect(() => {
    const popover = ref.current;
    const update = () => place(popover, anchorRef.current);
    // A <dialog> takes the focus as it opens, unless it is inert: the focus stays in the field
    popover.inert = true;
    popover.showPopover?.();
    popover.inert = false;
    update();

    window.addEventListener('scroll', update, true);
    window.addEventListener('resize', update);
    return () => {
      window.removeEventListener('scroll', update, true);
      window.removeEventListener('resize', update);
      popover.hidePopover?.();
    };
  }, [anchorRef]);

  // With the field, which moves when a message over it goes
  useLayoutEffect(() => place(ref.current, anchorRef.current));

  useEffect(() => {
    if (focusDay) { dayRef.current.focus(); }
  }, [focusDay]);

  useEffect(() => {
    if (moveFocusRef.current) {
      moveFocusRef.current = false;
      dayRef.current.focus();
    }
  }, [current]);

  /* Handlers */
  const onGridKeyDown = (e) => {
    const move = KEYS[e.key];
    if (!move) { return; }

    e.preventDefault();
    const next = fromDay(move(currentDay, e.shiftKey));
    if (next !== current) {
      moveFocusRef.current = true;
      setCurrent(next);
    }
  };

  /* Rendering */
  // Main Component
  return (
    <dialog
      ref={ref}
      id={id}
      popover="manual"
      aria-label={`Choose ${label.toLowerCase()}`}
      className="ride-datetime-popover"
      tabIndex={-1}>
      <div
        role="none"
        className="ride-datetime-popover-body"
        // A click here leaves the focus where it is, unless it is on the time
        onMouseDown={(e) => { if (!e.target.closest('.ride-datetime-time')) { e.preventDefault(); } }}>
        <div className="ride-datetime-head">
          <button type="button" aria-label="Previous month" onClick={() => setCurrent(fromDay(addMonths(currentDay, -1)))}>
            <FontAwesomeIcon icon={faChevronLeft} aria-hidden="true" />
          </button>
          <span id={`${baseId}-month`} aria-live="polite">{format(currentDay, 'MMMM yyyy')}</span>
          <button type="button" aria-label="Next month" onClick={() => setCurrent(fromDay(addMonths(currentDay, 1)))}>
            <FontAwesomeIcon icon={faChevronRight} aria-hidden="true" />
          </button>
        </div>

        <div role="grid" aria-labelledby={`${baseId}-month`} tabIndex={-1} onKeyDown={onGridKeyDown}>
          <div role="row" className="ride-datetime-weekdays">
            {WEEKDAYS.map((day) => (
              <span key={day} role="columnheader" aria-label={day}>{day.slice(0, 2)}</span>
            ))}
          </div>

          {weeks.map((week) => (
            <div key={fromDay(week[0])} role="row" className="ride-datetime-week">
              {week.map((date) => {
                const day = fromDay(date);
                const isSelected = day === selected;
                return (
                  <span key={day} role="gridcell" aria-selected={isSelected}>
                    <button
                      ref={day === current ? dayRef : undefined}
                      type="button"
                      className={isSameMonth(date, currentDay) ? '' : 'other-month'}
                      tabIndex={day === current ? 0 : -1}
                      aria-label={`${format(date, 'EEEE, MMMM d, yyyy')}${isSelected ? ', selected' : ''}`}
                      aria-current={day === today ? 'date' : undefined}
                      onClick={() => {
                        setCurrent(day);
                        onPick(day);
                      }}>
                      {date.getDate()}
                    </button>
                  </span>
                );
              })}
            </div>
          ))}
        </div>

        {onTypeTime &&
          <div className="ride-datetime-foot">
            <label className={`ride-datetime-time ${badTime && timeTouched ? 'invalid' : ''}`}>
              <input
                type="text"
                value={typedTime ?? formatTime(value.slice(11))}
                placeholder={formatTime(now.slice(11))}
                autoComplete="off"
                spellCheck={false}
                aria-label={zone ? `Time, ${zone}` : 'Time'}
                aria-invalid={(badTime && timeTouched) || undefined}
                aria-describedby={badTime && timeTouched ? `${baseId}-time-error` : undefined}
                onChange={(e) => onTypeTime(e.target.value)}
                onFocus={(e) => e.target.select()}
                onBlur={() => {
                  setTimeTouched(true);
                  onTimeBlur();
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    setTimeTouched(true);
                    onConfirm();
                  }
                }} />
              <span aria-hidden="true">{zone}</span>
            </label>

            <button
              type="button"
              className="ride-datetime-confirm"
              aria-label="Set date and time"
              onClick={() => {
                setTimeTouched(true);
                onConfirm();
              }}>
              <FontAwesomeIcon icon={faCircleCheck} aria-hidden="true" />
            </button>
          </div>
        }

        {badTime && timeTouched &&
          <p id={`${baseId}-time-error`} role="alert" className="ride-field-message ride-field-error">
            Enter a time like 9:00 AM, 930 or 5p
          </p>
        }
      </div>
    </dialog>
  );
}
