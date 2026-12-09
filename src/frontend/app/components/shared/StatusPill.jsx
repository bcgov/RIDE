// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCircleExclamation } from '@fortawesome/pro-regular-svg-icons';

// Styling
import './StatusPill.scss';

// Event status pill (Pills / Event Status, Awaiting approval).
// Props:
//   children: the status text; 'Awaiting approval' when not given
//   className
export default function StatusPill(props) {
  /* Setup */
  // Props
  const { children = 'Awaiting approval', className } = props;

  /* Rendering */
  // Main Component
  return (
    <span className={`ride-status-pill ${className || ''}`}>
      <FontAwesomeIcon icon={faCircleExclamation} aria-hidden="true" />
      {children}
    </span>
  );
}
