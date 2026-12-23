// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';

// Styling
import './Chip.scss';

// Toggle chip (Form / Chips).
// Props:
//   pressed: whether it is on
//   onChange: called with the new pressed value
//   icon: optional Font Awesome icon before the label
//   children: the label
//   className; any other props go on the <button>
export default function Chip(props) {
  /* Setup */
  // Props
  const { pressed, onChange, icon, children, className, ...rest } = props;

  /* Rendering */
  // Main Component
  return (
    <button
      {...rest}
      type="button"
      className={`ride-chip ${className || ''}`}
      aria-pressed={!!pressed}
      onClick={() => onChange(!pressed)}>
      {icon && <FontAwesomeIcon icon={icon} aria-hidden="true" />}
      <span className="ride-chip-text">{children}</span>
    </button>
  );
}
