// React
import { useEffect, useId, useRef, useState } from 'react';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  faArrowsRotate, faCircleExclamation, faHourglassEnd,
} from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import { getLater } from './index';
import DateTimeField from './fields/DateTimeField';
import Chip from '../../components/shared/Chip';
import FormCard from '../../components/shared/FormCard';
import FormField from '../../components/shared/FormField';

// Fields shown when an event loads: each one with a value, and Next update when neither has one
function initialShown(timing) {
  return {
    next: !!timing.nextUpdate || !timing.endTime,
    end: !!timing.endTime,
  };
}

export default function EventTiming({ errors, event, dispatch, isRoadCondition }) {
  /* Setup */
  const { timing } = event;
  const timeZone = event.location.start.timezone;

  const nextId = useId();
  const endId = useId();

  // Refs
  const endRef = useRef();
  const focusEndRef = useRef(false);

  // States
  const eventKey = `${event.id} ${event.version}`;
  const [shown, setShown] = useState(() => initialShown(timing));
  const [shownKey, setShownKey] = useState(eventKey);

  // Another event or version loaded
  if (shownKey !== eventKey) {
    setShownKey(eventKey);
    setShown(initialShown(timing));
  }

  // A value set elsewhere (switching type restores Next update) shows its field
  const showNext = shown.next || !!timing.nextUpdate;
  const showEnd = shown.end || !!timing.endTime;

  // Effects
  // Turning End time on focuses its empty field
  useEffect(() => {
    if (showEnd && focusEndRef.current) {
      focusEndRef.current = false;
      endRef.current?.focus();
    }
  }, [showEnd]);

  /* Handlers */
  const setNextUpdate = (value) => dispatch({
    type: 'set',
    value: { nextUpdate: value, nextUpdateIsDefault: false, section: 'timing' },
  });

  // Clearing it lets a severity change refill it, as before (reducer 'set severity')
  const clearNextUpdate = () => dispatch({
    type: 'set',
    value: { nextUpdate: null, nextUpdateIsDefault: true, section: 'timing' },
  });

  const setEndTime = (value) => dispatch({
    type: 'set',
    value: { endTime: value, section: 'timing' },
  });

  // Off clears the value, and stops a severity change refilling it (reducer 'set severity');
  // on restores the default for the severity
  const toggleNext = (on) => {
    if (on) {
      dispatch({
        type: 'set',
        value: { nextUpdate: getLater(event.details.severity), nextUpdateIsDefault: true, section: 'timing' },
      });
      setShown({ next: true, end: showEnd });

    } else if (showEnd) {
      setNextUpdate(null);
      setShown({ next: false, end: true });
    }
  };

  const toggleEnd = (on) => {
    if (on) {
      focusEndRef.current = true;
      setShown({ next: showNext, end: true });

    } else if (showNext) {
      setEndTime(null);
      setShown({ next: true, end: false });
    }
  };

  /* Rendering */
  // Sub components
  // name: the input's accessible name, which holds the visible label
  const nextField = (label, name) => (
    <FormField label={label} htmlFor={nextId} error={errors.nextUpdate}>
      {({ describedBy }) => (
        <DateTimeField
          id={nextId}
          label={name}
          value={timing.nextUpdate}
          timeZone={timeZone}
          describedBy={describedBy}
          invalid={!!errors.nextUpdate}
          onChange={setNextUpdate}
          onClear={clearNextUpdate} />
      )}
    </FormField>
  );

  // Main Component
  // Road conditions: one required Next update
  if (isRoadCondition) {
    return (
      <FormCard title="Next update" className="event-timing-card" bodyClassName="event-timing-body">
        {nextField('Date and time', 'Next update date and time')}
      </FormCard>
    );
  }

  const timingError = !timing.nextUpdate && !timing.endTime && errors['Manage Timing By'];

  return (
    <FormCard
      title="Event timing"
      className="event-timing-card"
      bodyClassName="event-timing-body"
      actions={<>
        { timingError &&
          <p className="ride-field-message ride-field-error event-timing-error" data-invalid="">
            <FontAwesomeIcon icon={faCircleExclamation} aria-hidden="true" />
            {timingError}
          </p>
        }

        {/* At least one stays on, so the last one on can't be turned off */}
        <div className="event-timing-chips" role="group" aria-label="Fields shown">
          <Chip
            icon={faArrowsRotate}
            pressed={showNext}
            aria-disabled={(showNext && !showEnd) || undefined}
            onChange={toggleNext}>
            Next update
          </Chip>

          <Chip
            icon={faHourglassEnd}
            pressed={showEnd}
            aria-disabled={(showEnd && !showNext) || undefined}
            onChange={toggleEnd}>
            End time
          </Chip>
        </div>
      </>}>

      {showNext && nextField('Next update', 'Next update')}

      {showEnd &&
        <FormField label="End time" htmlFor={endId} error={errors.endTime}>
          {({ describedBy }) => (
            <DateTimeField
              id={endId}
              label="End time"
              value={timing.endTime}
              timeZone={timeZone}
              describedBy={describedBy}
              invalid={!!errors.endTime}
              inputRef={endRef}
              onChange={setEndTime} />
          )}
        </FormField>
      }
    </FormCard>
  );
}
