// React
import { useEffect, useId, useRef, useState } from 'react';

// External imports
import { faArrowsRotate, faHourglassEnd } from '@fortawesome/pro-regular-svg-icons';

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

// onEndShown: called with whether End time is on, though it may still be empty
export default function EventTiming({ errors, event, dispatch, isRoadCondition, onEndShown }) {
  /* Setup */
  const { timing } = event;
  const timeZone = event.location.start.timezone;

  const nextId = useId();
  const endId = useId();
  const timingErrorId = useId();

  // Refs
  const endRef = useRef();
  const focusEndRef = useRef(false);

  // States
  const eventKey = `${event.id} ${event.version}`;
  const [shown, setShown] = useState(() => initialShown(timing));
  const [shownKey, setShownKey] = useState(eventKey);
  // Whether a field holds a change that isn't in the event yet
  const [nextChanging, setNextChanging] = useState(false);
  const [endChanging, setEndChanging] = useState(false);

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

  useEffect(() => {
    onEndShown?.(!isRoadCondition && showEnd);
    return () => onEndShown?.(false);
  }, [isRoadCondition, showEnd, onEndShown]);

  /* Handlers */
  const setNextUpdate = (value) => dispatch({
    type: 'set',
    value: { nextUpdate: value, nextUpdateIsDefault: false, section: 'timing' },
  });

  // Clearing it lets a severity change refill it (reducer 'set severity')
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
  // The errors go with the first change to a date: going on blur, they would move the fields
  // under the mouse and lose the click
  const nextError = !nextChanging && errors.nextUpdate;
  const endError = !endChanging && errors.endTime;

  // Neither is set, which is an error of both fields
  const isUnset = !timing.nextUpdate && !timing.endTime && !nextChanging && !endChanging;
  const timingError = isUnset && errors['Manage Timing By'];
  const describe = (describedBy) => [timingError && timingErrorId, describedBy].filter(Boolean).join(' ') || undefined;

  // Sub components
  const nextField = (
    <FormField label="Next update" htmlFor={nextId} error={nextError}>
      {({ describedBy }) => (
        <DateTimeField
          id={nextId}
          label="Next update"
          value={timing.nextUpdate}
          timeZone={timeZone}
          describedBy={describe(describedBy)}
          invalid={!!(nextError || timingError)}
          onChanging={setNextChanging}
          onChange={setNextUpdate}
          onClear={clearNextUpdate} />
      )}
    </FormField>
  );

  // Main Component
  // Road conditions: one required Next update
  if (isRoadCondition) {
    return (
      <FormCard title="Next update" className="event-timing-card single" bodyClassName="event-timing-body">
        {nextField}
      </FormCard>
    );
  }

  return (
    <FormCard
      title="Event timing"
      className="event-timing-card"
      bodyClassName="event-timing-body"
      actions={
        // At least one stays on, so the last one on can't be turned off
        <fieldset className="event-timing-chips" aria-label="Fields shown">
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
        </fieldset>
      }>

      { timingError &&
        <p id={timingErrorId} className="ride-field-message ride-field-error event-timing-error" data-invalid="">
          {timingError}
        </p>
      }

      {showNext && nextField}

      {showEnd &&
        <FormField label="End time" htmlFor={endId} error={endError}>
          {({ describedBy }) => (
            <DateTimeField
              id={endId}
              label="End time"
              value={timing.endTime}
              timeZone={timeZone}
              describedBy={describe(describedBy)}
              invalid={!!(endError || timingError)}
              inputRef={endRef}
              onChanging={setEndChanging}
              onChange={setEndTime} />
          )}
        </FormField>
      }
    </FormCard>
  );
}
