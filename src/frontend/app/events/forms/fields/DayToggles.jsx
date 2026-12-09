// Internal imports
import { DAYS, DAY_LONG, DAY_SHORT } from '../schedules';

// Styling
import './DayToggles.scss';

// Seven day toggles, Mon to Sun, as pressed buttons.
// Props:
//   value: object with mon … sun booleans (a schedule)
//   onToggle: called with the day key and its new on value
//   clash: optional day keys outlined as clashing with another schedule
//   labelledBy: id of the visible label for the group
//   firstRef: ref to the first toggle, to focus it
//   className
export default function DayToggles(props) {
  /* Setup */
  // Props
  const { value, onToggle, clash, labelledBy, firstRef, className } = props;

  /* Rendering */
  // Main Component
  return (
    <div className={`ride-day-toggles ${className || ''}`} role="group" aria-labelledby={labelledBy}>
      {DAYS.map((day, i) => (
        <button
          key={day}
          ref={i === 0 ? firstRef : undefined}
          type="button"
          className={`ride-day-toggle ${clash?.includes(day) ? 'clash' : ''}`}
          aria-pressed={!!value[day]}
          aria-label={DAY_LONG[day]}
          onClick={() => onToggle(day, !value[day])}>
          {DAY_SHORT[day]}
        </button>
      ))}
    </div>
  );
}
