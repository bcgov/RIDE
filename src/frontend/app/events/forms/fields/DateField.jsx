// React
import { useId, useRef, useState } from 'react';

// External imports
import { format } from 'date-fns';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCalendarDays, faCircleExclamation } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import DateTimePopover from './DateTimePopover';
import { fromDay, parseDate, toDay } from './dateTimeText';

// Styling
import './DateField.scss';

// Date field, for beside a TimeField: shows "Fri May 9, 2025". It can be typed
// ("may 9") or picked from the calendar that a click, Enter or the down arrow opens.
// Text that can't be read stays as typed.
// Props:
//   id: the input's id
//   label: accessible name
//   value: 'YYYY-MM-DD' or ''
//   badText: text that couldn't be read, kept by the parent
//   onChange: called with the new 'YYYY-MM-DD', or '' when emptied
//   onBadText: called with the text that couldn't be read, or null once it can be
//   describedBy: ids of hints and errors for the input
//   invalid: marks the field invalid
//   placeholder
export default function DateField(props) {
  /* Setup */
  // Props
  const {
    id, label, value, badText, onChange, onBadText, describedBy, invalid, placeholder = 'Date',
  } = props;

  const popoverId = `${useId()}-popover`;

  // Refs
  const ref = useRef();
  const boxRef = useRef();

  // States
  const [typed, setTyped] = useState(null); // text in the field while it is being typed
  const [open, setOpen] = useState(false);
  const [inCalendar, setInCalendar] = useState(false); // the focus belongs on a day

  const today = fromDay(new Date());
  const text = badText ?? (value && format(toDay(value), 'EEE MMM d, yyyy'));
  const parsed = typed === null ? value : parseDate(typed, today);

  /* Handlers */
  const close = () => {
    setTyped(null);
    setOpen(false);
    setInCalendar(false);
  };

  const save = (date) => {
    if (badText != null) { onBadText(null); }
    if (date !== value) { onChange(date); }
  };

  const commit = () => {
    close();
    if (typed === null || typed === text) { return; }

    if (parsed === null) {
      onBadText(typed);
    } else {
      save(parsed);
    }
  };

  const pick = (date) => {
    close();
    save(date);
    ref.current.focus();
  };

  const onKeyDown = (e) => {
    if (e.key !== 'Escape' || (!open && typed === null)) { return; }

    e.preventDefault();
    e.stopPropagation();
    close();
    ref.current.focus();
  };

  const onInputKeyDown = (e) => {
    if (e.key === 'Enter' && typed !== null) {
      e.preventDefault();
      commit();
    } else if (e.key === 'Enter' || e.key === 'ArrowDown') {
      e.preventDefault();
      setOpen(true);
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
    <div role="none" onBlur={onBlur} onKeyDown={onKeyDown}>
      <div ref={boxRef} className={`ride-date ${invalid ? 'invalid' : ''}`}>
        <input
          id={id}
          ref={ref}
          type="text"
          role="combobox"
          className="ride-date-input"
          value={typed ?? text}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          aria-label={label}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? popoverId : undefined}
          aria-describedby={describedBy}
          aria-invalid={invalid || undefined}
          onChange={(e) => setTyped(e.target.value)}
          onClick={(e) => {
            if (open) { return; }
            e.target.select(); // typing replaces it all
            setOpen(true);
          }}
          onFocus={() => setInCalendar(false)}
          onKeyDown={onInputKeyDown} />

        <FontAwesomeIcon
          icon={invalid ? faCircleExclamation : faCalendarDays}
          className="ride-date-icon"
          aria-hidden="true" />
      </div>

      {open &&
        <DateTimePopover
          id={popoverId}
          label={label}
          anchorRef={boxRef}
          value={parsed ?? value}
          now={today}
          focusDay={inCalendar}
          onPick={pick} />
      }
    </div>
  );
}
