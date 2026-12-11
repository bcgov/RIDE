// React
import { useRef, useState } from 'react';

// External imports
import { format } from 'date-fns';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCalendarClock, faDeleteLeft } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import Tooltip from '../../../components/shared/Tooltip';
import { getTz, tzAware, tzUnaware } from '../shared';

// Styling
import './DateTimeField.scss';

// The value as the native input's naive 'YYYY-MM-DDThh:mm' in the given zone
// (browser time without one); '' when empty or unreadable
export function toLocalValue(value, timeZone) {
  if (!value) { return ''; }
  const datetime = new Date(value);
  if (isNaN(datetime.valueOf())) { return ''; }
  return tzUnaware(datetime, timeZone);
}

// Date and time field: shows "December 31, 2025, 12:15 PM PST", and the native
// datetime-local input while focused. A click opens the browser's picker.
// Props:
//   id: the input's id, for a FormField's htmlFor
//   value: Date, TZDate, ISO string, datetime-local string, '' or null
//   timeZone: IANA zone the value is shown and entered in; browser time when missing
//   onChange: called on blur with the new TZDate, or null when cleared
//   onClear: optional; called instead of onChange(null) by the clear button
//   label: accessible name; also names the clear button ("Clear next update")
//   labelledBy: id of a visible label; used instead of label for the input
//   describedBy: ids of hints and errors for the input
//   invalid: marks the input invalid
//   placeholder: text when empty
//   inputRef: ref to the input, to focus it
//   className
export default function DateTimeField(props) {
  /* Setup */
  // Props
  const {
    id, value, timeZone, onChange, onClear, label, labelledBy, describedBy, invalid,
    placeholder = 'Select a date and time', inputRef, className,
  } = props;

  // Refs
  const ownRef = useRef();
  const ref = inputRef || ownRef;

  const local = toLocalValue(value, timeZone);

  // States
  const [draft, setDraft] = useState(local);
  const [synced, setSynced] = useState(local);
  const [focused, setFocused] = useState(false);

  // Follow the value when it changes outside the field
  if (synced !== local) {
    setSynced(local);
    setDraft(local);
  }

  const shown = draft ? tzAware(draft, timeZone) : null;
  const zone = getTz(shown, timeZone);
  const text = shown ? `${format(shown, 'MMMM d, yyyy, h:mm a')} ${zone || ''}`.trim() : placeholder;

  /* Handlers */
  const openPicker = () => {
    const input = ref.current;
    if (!input) { return; }

    input.focus();
    try {
      input.showPicker();
    } catch {
      // not supported, or the picker is already open
    }
  };

  const commit = () => {
    setFocused(false);
    if (draft === local) { return; }
    onChange(draft ? tzAware(draft, timeZone) : null);
  };

  const clear = (e) => {
    e.stopPropagation();
    setDraft('');
    (onClear || onChange)(null);
    ref.current?.focus();
  };

  /* Rendering */
  // Main Component
  return (
    <div
      className={`ride-datetime ${draft ? '' : 'empty'} ${className || ''}`}
      data-focused={focused ? '' : undefined}
      role="presentation"
      onClick={openPicker}>
      <FontAwesomeIcon icon={faCalendarClock} className="ride-datetime-icon" aria-hidden="true" />

      <span className="ride-datetime-value">
        <span className="ride-datetime-text" aria-hidden="true">{text}</span>

        <input
          id={id}
          ref={ref}
          type="datetime-local"
          className="ride-datetime-input"
          value={draft}
          aria-label={labelledBy ? undefined : label}
          aria-labelledby={labelledBy}
          aria-describedby={describedBy}
          aria-invalid={invalid || undefined}
          onChange={(e) => setDraft(e.target.value)}
          onFocus={() => setFocused(true)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              openPicker();
            }
          }} />
      </span>

      {focused && zone &&
        <span className="ride-datetime-zone">{zone}</span>
      }

      {draft &&
        <Tooltip text="Clear">
          <button
            type="button"
            className="ride-datetime-clear"
            aria-label={`Clear ${(label || 'date and time').toLowerCase()}`}
            onClick={clear}>
            <FontAwesomeIcon icon={faDeleteLeft} aria-hidden="true" />
          </button>
        </Tooltip>
      }
    </div>
  );
}
