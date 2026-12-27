// External imports
import { tz } from '@date-fns/tz';
import { format } from 'date-fns';

// Internal imports
import { lengthenWeekday } from '../../components/shared/DateUserCell';
import { getTz } from '../forms/shared';

// Styling
import './VersionStamp.scss';

// 'Thurs, December 25, 2025, 10:00 am PST', in the event's time zone
export function formatVersionTime(date, timeZone) {
  if (!date) { return ''; }
  const time = format(new Date(date), 'EEE, MMMM d, y, h:mm aaa', timeZone ? { in: tz(timeZone) } : undefined);
  return `${lengthenWeekday(time)} ${getTz(date, timeZone)}`;
}

// 'Thurs, December 25, 2025', in the event's time zone
export function formatVersionDay(date, timeZone) {
  if (!date) { return ''; }
  return lengthenWeekday(format(new Date(date), 'EEE, MMMM d, y', timeZone ? { in: tz(timeZone) } : undefined));
}

// A version's number in a box and when it was saved.
// Props:
//   event: that version of the event
export default function VersionStamp({ event }) {
  /* Rendering */
  // Main Component
  return (
    <span className="version-stamp">
      <span className="version-stamp-number" role="img" aria-label={`Version ${event.version}`}>
        V{event.version}
      </span>

      <time dateTime={event.last_updated}>
        {formatVersionTime(event.last_updated, event.location.start?.timezone)}
      </time>
    </span>
  );
}
