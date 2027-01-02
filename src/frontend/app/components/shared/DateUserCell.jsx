// Internal imports
import { getTz } from '../../events/forms/shared';
import usePast from '../../shared/usePast';
import StatusPill from './StatusPill';
import TruncatedText from './TruncatedText';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCalendarDay, faCircleUser, faClock } from '@fortawesome/pro-regular-svg-icons';

// Styling
import './DateUserCell.scss';

const TIME_ZONE = 'America/Vancouver';

function getUserName(user) {
  return [user?.first_name, user?.last_name].filter(Boolean).join(' ') || user?.email || user?.username;
}

// Tue and Thu, at the start of a date, as Tues and Thurs
export function lengthenWeekday(text) {
  return text.replace(/^Tue\b/, 'Tues').replace(/^Thu\b/, 'Thurs');
}

// Time, date and person of a list row, a line each. Empty without a date.
// Props:
//   date: ISO string or Date, shown in BC time
//   user: { first_name, last_name, email, username }; first and last name, else the email,
//     else the username
//   due: the date is a deadline: once it passes, red with an "Overdue" pill
export default function DateUserCell(props) {
  /* Setup */
  // Props
  const { date, user, due } = props;

  /* Hooks */
  const isOverdue = usePast(due ? date : null);

  /* Rendering */
  if (!date) { return null; }

  const dateObj = new Date(date);

  const time = dateObj.toLocaleTimeString('en-CA', {
    hour: 'numeric', minute: '2-digit', hour12: true, timeZone: TIME_ZONE,
  }).replaceAll('.', '');  // "1:18 pm", not "1:18 p.m."

  const day = lengthenWeekday(dateObj.toLocaleDateString('en-CA', {
    weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: TIME_ZONE,
  }));

  const name = getUserName(user);

  // Main Component
  return (
    <div className={`ride-date-user ${isOverdue ? 'overdue' : ''}`}>
      <div className="ride-date-user-row">
        <FontAwesomeIcon icon={faClock} aria-hidden="true" />
        <span>{time} {getTz(dateObj, TIME_ZONE)}</span>
      </div>

      <div className="ride-date-user-row">
        <FontAwesomeIcon icon={faCalendarDay} aria-hidden="true" />
        <span>{day}</span>
      </div>

      {name &&
        <div className="ride-date-user-row">
          <FontAwesomeIcon icon={faCircleUser} aria-hidden="true" />
          <TruncatedText>{name}</TruncatedText>
        </div>
      }

      {isOverdue &&
        <StatusPill status="overdue" />
      }
    </div>
  );
}
