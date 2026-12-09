// React
import { useState } from 'react';

// Internal imports
import Tooltip from '../components/shared/Tooltip';
import { formatDate, formatTime } from '../shared';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCalendarDay, faCircleUser, faClock } from '@fortawesome/pro-regular-svg-icons';

// Date cell: the time, the date and who, if given.
// Props:
//   date: the time to show; nothing shows without it
//   user: { username } of who reported or updated it
//   overdue: red, with an Overdue pill under the date
export default function When(props) {
  /* Setup */
  // Props
  const { date, user, overdue } = props;

  // States
  const [cutOff, setCutOff] = useState(false);

  /* Rendering */
  // Main Component
  if (!date) { return null; }

  const username = user?.username;

  return (
    <div className={`avalanche-when ${overdue ? 'avalanche-when--overdue' : ''}`}>
      <span className="avalanche-when-line">
        <FontAwesomeIcon icon={faClock} aria-hidden="true" />
        {formatTime(date)}
      </span>

      <span className="avalanche-when-line">
        <FontAwesomeIcon icon={faCalendarDay} aria-hidden="true" />
        {formatDate(date)}
      </span>

      {username &&
        <span className="avalanche-when-line">
          <FontAwesomeIcon icon={faCircleUser} aria-hidden="true" />

          {/* the full name in a tooltip, only when it is cut off */}
          <Tooltip text={cutOff ? username : ''}>
            <span
              className="avalanche-when-by"
              onPointerEnter={(e) => setCutOff(e.currentTarget.scrollWidth > e.currentTarget.clientWidth + 1)}>
              {username}
            </span>
          </Tooltip>
        </span>
      }

      {overdue &&
        <span className="avalanche-overdue">Overdue</span>
      }
    </div>
  );
}
