// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCircleExclamation, faHourglassEnd, faRoadCircleCheck } from '@fortawesome/pro-regular-svg-icons';

// Styling
import './StatusPill.scss';

const STATUSES = {
  awaiting: { text: 'Awaiting approval', icon: faCircleExclamation },
  clearing: { text: 'Clearing requested' },
  cleared: { text: 'Cleared', icon: faRoadCircleCheck },
  expired: { text: 'Expired', icon: faHourglassEnd },
  overdue: { text: 'Overdue' },
  adhoc: { text: 'Ad-hoc' },
};

// Status pill.
// Props:
//   status: 'awaiting' (Awaiting approval, default), 'clearing' (Clearing requested),
//     'cleared', 'expired', 'overdue' or 'adhoc' (Ad-hoc)
//   children: replaces the status text. In a list row, a change awaiting approval is
//     'clearing' with the text "Awaiting approval", so that both requests look alike
//   className
export default function StatusPill(props) {
  /* Setup */
  // Props
  const { status = 'awaiting', children, className } = props;

  const { text, icon } = STATUSES[status];

  /* Rendering */
  // Main Component
  return (
    <span className={`ride-status-pill ride-status-pill--${status} ${className || ''}`}>
      {icon &&
        <FontAwesomeIcon icon={icon} aria-hidden="true" />
      }

      <span className="ride-status-pill-text">{children || text}</span>
    </span>
  );
}
