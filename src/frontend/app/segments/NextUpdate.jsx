// React
import { useId, useState } from 'react';

// Internal imports
import FormCard from '../components/shared/FormCard';
import DateField from '../events/forms/fields/DateField';
import TimeField from '../events/forms/fields/TimeField';
import { formatClock } from '../events/forms/schedules';
import { getTz, tzUnaware } from '../events/forms/shared';

// The error of an event without a next update
export const NEXT_UPDATE_MISSING = 'Next update date and time are required';

// Card with the time and the date of the next update, in the browser's time zone
export default function NextUpdate({ errors, event, dispatch }) {
  /* Setup */
  const { nextUpdate } = event.timing;

  const baseId = useId();
  const timeId = `${baseId}-time`;
  const zoneId = `${baseId}-zone`;
  const errorId = `${baseId}-error`;

  // States
  // Each part is kept while the other is empty; the event has both or none
  const [parts, setParts] = useState(() => {
    const [date = '', time = ''] = tzUnaware(nextUpdate).split('T');
    return { date, time };
  });
  const [badTime, setBadTime] = useState(null);  // text that can't be read as a time
  const [badDate, setBadDate] = useState(null);  // or as a date
  const [typing, setTyping] = useState(false);  // text is changed and not taken over yet

  /* Handlers */
  const change = (changed) => {
    const next = { ...parts, ...changed };
    setParts(next);
    dispatch({
      type: 'set',
      value: {
        nextUpdate: next.date && next.time ? new Date(`${next.date}T${next.time}`) : null,
        nextUpdateIsDefault: false,
        section: 'timing',
      },
    });
  };

  const changeBadTime = (text) => {
    setBadTime(text);
    if (text != null) { change({ time: '' }); }
  };

  const changeBadDate = (text) => {
    setBadDate(text);
    if (text != null) { change({ date: '' }); }
  };

  /* Rendering */
  // Goes with the first change to the text: going on blur, it would move the fields
  // under the mouse and lose the click
  let error = !typing && errors.nextUpdate;
  const isMissing = error === NEXT_UPDATE_MISSING;
  if (isMissing && (parts.date || parts.time)) {
    error = `Next update ${parts.date ? 'time' : 'date'} is required`;
  }
  if (badTime != null) {
    error = 'Enter a time such as 7:00am';
  } else if (badDate != null) {
    error = 'Enter a date such as Dec 31';
  }
  const describedBy = error ? `${zoneId} ${errorId}` : zoneId;

  // Main Component
  return (
    <FormCard
      title="Next update"
      heading="h3"
      className="rcs-next-update"
      actions={<span id={zoneId} className="rcs-zone">{getTz(nextUpdate || new Date())}</span>}>
      <div
        className="ride-field"
        data-invalid={error ? '' : undefined}
        onInput={() => setTyping(true)}
        onBlur={() => setTyping(false)}>
        <div className="rcs-next-update-fields">
          <div>
            <label className="rcs-hidden-label" htmlFor={timeId}>Next update time</label>
            <TimeField
              id={timeId}
              format={formatClock}
              value={parts.time || null}
              badText={badTime}
              describedBy={describedBy}
              invalid={badTime != null || (!!error && badDate == null && !(isMissing && parts.time))}
              onChange={(time) => change({ time: time || '' })}
              onBadText={changeBadTime} />
          </div>

          <DateField
            label="Next update date"
            value={parts.date}
            badText={badDate}
            describedBy={describedBy}
            invalid={badDate != null || (!!error && badTime == null && !(isMissing && parts.date))}
            onChange={(date) => change({ date })}
            onBadText={changeBadDate} />
        </div>

        {error &&
          <p id={errorId} className="ride-field-message ride-field-error">
            {error}
          </p>
        }
      </div>
    </FormCard>
  );
}
