// React
import { useEffect, useId, useRef, useState } from 'react';

// External imports
import { format } from 'date-fns';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCalendarClock, faCalendarDays, faCircleExclamation, faDeleteLeft } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import Tooltip from '../../../components/shared/Tooltip';
import { parseTime } from '../schedules';
import { getTz, tzAware, tzUnaware } from '../shared';
import DateTimePopover from './DateTimePopover';
import { parseDate, parseDateTime } from './dateTimeText';

// Styling
import './DateTimeField.scss';

// The value as a naive 'YYYY-MM-DDThh:mm' in the given zone (browser time without
// one); '' when empty or unreadable
function toLocalValue(value, timeZone) {
  if (!value) { return ''; }
  const datetime = new Date(value);
  if (Number.isNaN(datetime.valueOf())) { return ''; }
  return tzUnaware(datetime, timeZone);
}

// Date and time field: shows "December 31, 2025, 12:15 PM PST". It can be typed
// ("dec 31 5p"; see dateTimeText.js) or picked from the calendar that a click, Enter or
// the down arrow opens. Leaving the field keeps what was entered; Escape doesn't.
// With dateOnly it shows "December 31, 2025", takes no time and closes when a day is picked.
// Props:
//   id: the input's id, for a FormField's htmlFor
//   value: Date, TZDate, ISO string, datetime-local string, '' or null
//   timeZone: IANA zone the value is shown and entered in; browser time when missing
//   dateOnly: takes a date without a time
//   endOfDay: with dateOnly, a date is the last minute of its day (23:59) instead of the
//     first (00:00), both in timeZone
//   onChange: called on leaving the field, Enter, the calendar's check button or, with
//     dateOnly, picking a day, with the new TZDate, or null when cleared
//   onClear: optional; called instead of onChange(null) by the clear button
//   onChanging: optional; called with whether the field holds a change that isn't passed on
//     yet. An error about the value can go by it, without waiting for the field to be left
//   label: accessible name; also names the clear button ("Clear next update")
//   labelledBy: id of a visible label; used instead of label for the input
//   describedBy: ids of hints and errors for the input
//   invalid: marks the input invalid and shows an icon
//   placeholder: text when empty
//   inputRef: ref to the input, to focus it
//   className
export default function DateTimeField(props) {
  /* Setup */
  // Props
  const {
    id, value, timeZone, dateOnly, endOfDay, onChange, onClear, onChanging, label, labelledBy, describedBy,
    invalid, placeholder = dateOnly ? 'Select a date' : 'Select a date and time', inputRef, className,
  } = props;

  const baseId = useId();
  const popoverId = `${baseId}-popover`;
  const problemId = `${baseId}-problem`;
  const name = label || (dateOnly ? 'Date' : 'Date and time');

  // Refs
  const ownRef = useRef();
  const ref = inputRef || ownRef;
  const boxRef = useRef();

  const local = toLocalValue(value, timeZone);

  // States
  const [draft, setDraft] = useState(local);
  const [synced, setSynced] = useState(local);
  const [typed, setTyped] = useState(null); // text in the field while it is being typed
  const [typedTime, setTypedTime] = useState(null); // the same in the calendar's time field
  const [open, setOpen] = useState(false);
  const [inCalendar, setInCalendar] = useState(false); // the focus belongs on a day
  const [problem, setProblem] = useState('');
  const [clock, setClock] = useState(() => new Date()); // the time when the field was entered

  // Follow the value when it changes outside the field
  if (synced !== local) {
    setSynced(local);
    setDraft(local);
  }

  const changing = typed !== null || typedTime !== null || draft !== local;

  // Effects
  useEffect(() => {
    onChanging?.(changing);
    return () => onChanging?.(false);
  }, [changing, onChanging]);

  const now = tzUnaware(clock, timeZone);

  // A time that the clocks skip becomes the one that is really there
  const settle = (naive) => naive && tzUnaware(tzAware(naive, timeZone), timeZone);

  // A picked or typed date as a value; '' and null stay
  const wholeDay = (date) => date && `${date}T${endOfDay ? '23:59' : '00:00'}`;

  // Typed text as a value; '' when empty, null when it can't be read
  const read = (entered) => {
    if (dateOnly) { return wholeDay(parseDate(entered, now.slice(0, 10))); }

    const draftZone = getTz(draft ? tzAware(draft, timeZone) : clock, timeZone);
    return parseDateTime(entered, { current: draft, now, timeZone, zone: draftZone });
  };

  const parsed = typed === null ? draft : read(typed);

  // What the calendar shows: typed text as far as it can be read
  const shown = settle(parsed ?? draft);
  const shownDate = shown ? tzAware(shown, timeZone) : null;
  const zone = getTz(shownDate || clock, timeZone);
  let text = '';
  if (shownDate) {
    text = dateOnly
      ? format(shownDate, 'MMMM d, yyyy')
      : `${format(shownDate, 'MMMM d, yyyy, h:mm a')} ${zone || ''}`.trim();
  }

  /* Helpers */
  // The value with the time typed in the calendar; null when that can't be read
  const withTypedTime = (naive) => {
    const time = typedTime === null ? '' : parseTime(typedTime);
    if (time === null) { return null; }
    return time ? settle(`${(naive || now).slice(0, 10)}T${time}`) : naive;
  };

  const reset = (next) => {
    setDraft(next);
    setTyped(null);
    setTypedTime(null);
    setOpen(false);
    setInCalendar(false);
  };

  // Closes the field with this value, and passes it on when it is a new one
  const save = (next) => {
    reset(next);
    if (next !== local) { onChange(next ? tzAware(next, timeZone) : null); }
  };

  /* Handlers */
  const openCalendar = () => {
    setProblem('');
    setOpen(true);
  };

  const commit = () => {
    let next = withTypedTime(shown);
    if (parsed === null) {
      next = local;
      setProblem(dateOnly
        ? `“${typed}” is not a date, so nothing was changed. Try “Dec 31”.`
        : `“${typed}” is not a date and time, so nothing was changed. Try “Dec 31, 5:30 PM”.`);
    } else if (next === null) {
      next = shown;
      setProblem(`“${typedTime}” is not a time, so it was not changed. Try “5:30 PM”.`);
    }

    save(next);
  };

  const confirm = () => {
    if (withTypedTime(shown) === null) { return; } // the calendar shows why
    commit();
    ref.current.focus();
  };

  const pick = (date) => {
    if (dateOnly) {
      save(settle(wholeDay(date)));
      ref.current.focus();
      return;
    }

    const time = (withTypedTime(shown) || shown || now).slice(11);
    setDraft(settle(`${date}T${time}`));
    setTyped(null);
    if (withTypedTime(shown) !== null) { setTypedTime(null); }
  };

  // Typed text gives way to the date it was read as
  const tidyText = () => {
    if (typed !== null && parsed !== null) {
      setDraft(shown);
      setTyped(null);
    }
  };

  const tidyTime = () => {
    const next = withTypedTime(shown);
    if (next !== null) {
      setDraft(next);
      setTypedTime(null);
    }
  };

  const clear = (e) => {
    e.stopPropagation();
    reset('');
    setProblem('');
    (onClear || onChange)(null);
    ref.current?.focus();
  };

  const onKeyDown = (e) => {
    if (e.key !== 'Escape' || (!open && typed === null && draft === local)) { return; }

    e.preventDefault();
    e.stopPropagation();
    reset(local);
    ref.current.focus();
  };

  const onInputKeyDown = (e) => {
    if (e.key === 'Enter' && changing) {
      e.preventDefault();
      commit();
    } else if (e.key === 'Enter' || e.key === 'ArrowDown') {
      e.preventDefault();
      openCalendar();
      tidyText();
      setInCalendar(true);
    }
  };

  const onBlur = (e) => {
    // The focus is still inside, or only the browser's window lost it
    if (e.currentTarget.contains(e.relatedTarget) || document.activeElement === e.target) { return; }
    commit();
  };

  /* Rendering */
  // Main Component
  return (
    <div role="none" className={`ride-datetime-field ${className || ''}`} onBlur={onBlur} onKeyDown={onKeyDown}>
      <div ref={boxRef} role="none" className="ride-datetime" onClick={() => ref.current.focus()}>
        <FontAwesomeIcon
          icon={dateOnly ? faCalendarDays : faCalendarClock}
          className="ride-datetime-icon"
          aria-hidden="true" />

        <input
          id={id}
          ref={ref}
          type="text"
          role="combobox"
          className="ride-datetime-input"
          value={typed ?? text}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? popoverId : undefined}
          aria-label={labelledBy ? undefined : label}
          aria-labelledby={labelledBy}
          aria-describedby={[describedBy, problem && problemId].filter(Boolean).join(' ') || undefined}
          aria-invalid={invalid || undefined}
          onChange={(e) => {
            setProblem('');
            setTyped(e.target.value);
          }}
          onClick={(e) => {
            if (open) { return; }
            e.target.select(); // typing replaces it all
            openCalendar();
          }}
          onFocus={() => {
            setClock(new Date());
            setInCalendar(false);
          }}
          onBlur={tidyText}
          onKeyDown={onInputKeyDown} />

        {invalid &&
          <FontAwesomeIcon icon={faCircleExclamation} className="ride-datetime-error-icon" aria-hidden="true" />
        }

        {/* Also while emptied text isn't saved yet: the focus passes through it */}
        {(draft || typed || local) &&
          <Tooltip text="Clear">
            <button
              type="button"
              className="ride-datetime-clear"
              aria-label={`Clear ${name.toLowerCase()}`}
              onClick={clear}>
              <FontAwesomeIcon icon={faDeleteLeft} aria-hidden="true" />
            </button>
          </Tooltip>
        }
      </div>

      {open &&
        <DateTimePopover
          id={popoverId}
          label={name}
          anchorRef={boxRef}
          value={shown}
          now={now}
          zone={zone}
          focusDay={inCalendar}
          onPick={pick}
          typedTime={typedTime}
          onTypeTime={dateOnly ? undefined : setTypedTime} // without it, no time is shown
          onTimeBlur={tidyTime}
          onConfirm={confirm} />
      }

      <output id={problemId} className="ride-field-message ride-datetime-problem">{problem}</output>
    </div>
  );
}
