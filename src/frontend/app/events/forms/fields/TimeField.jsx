// React
import { useRef, useState } from 'react';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCircleExclamation, faClock } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import { formatTime, parseTime } from '../schedules';

// Styling
import './TimeField.scss';

// Typed time field: accepts "7a", "930", "1730", "5p" or "noon" and tidies it to
// "7:00 AM" on Enter, Tab or blur. Text that can't be read stays as typed.
// Props:
//   id: the input's id, for a FormField's htmlFor
//   value: 'HH:MM' or null
//   badText: text that couldn't be read, kept by the parent so it survives a remount
//   onChange: called with the new 'HH:MM', or null when emptied
//   onBadText: called with the text that couldn't be read, or null once it can be
//   describedBy: ids of hints and errors for the input
//   invalid: marks the field invalid (a class and aria-invalid, not data-invalid,
//     which the form scrolls to on every update)
//   inputRef: ref to the input, to focus it
//   format: how 'HH:MM' is shown: formatTime ("7:00 AM", default) or formatClock ("7:00am")
//   placeholder, className
export default function TimeField(props) {
  /* Setup */
  // Props
  const {
    id, value, badText, onChange, onBadText, describedBy, invalid, inputRef,
    format = formatTime, placeholder = 'Time', className,
  } = props;

  // Refs
  const ownRef = useRef();
  const ref = inputRef || ownRef;

  const shown = badText ?? format(value);

  // States
  const [draft, setDraft] = useState(shown);
  const [synced, setSynced] = useState(shown);

  // Follow the value when it changes outside the field
  if (synced !== shown) {
    setSynced(shown);
    setDraft(shown);
  }

  /* Handlers */
  const commit = () => {
    const parsed = parseTime(draft);
    if (parsed === null) {
      if (draft !== badText) { onBadText(draft); }
      return;
    }

    if (badText != null) { onBadText(null); }
    setDraft(format(parsed));
    if ((parsed || null) !== (value || null)) { onChange(parsed || null); }
  };

  /* Rendering */
  // Main Component
  return (
    <div className={`ride-time ${invalid ? 'invalid' : ''} ${className || ''}`}>
      <FontAwesomeIcon icon={faClock} className="ride-time-icon" aria-hidden="true" />

      <input
        id={id}
        ref={ref}
        type="text"
        className="ride-time-input"
        value={draft}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        aria-describedby={describedBy}
        aria-invalid={invalid || undefined}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commit();
          }
        }} />

      {invalid &&
        <FontAwesomeIcon icon={faCircleExclamation} className="ride-time-error-icon" aria-hidden="true" />
      }
    </div>
  );
}
