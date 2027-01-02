// React
import 'react';

// External imports
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faArrowRightArrowLeft, faLocationCrosshairs } from '@fortawesome/pro-regular-svg-icons';
import { faCircleDot } from '@fortawesome/pro-solid-svg-icons';

// Internal imports
import Tabs from '../../../shared/Tabs';
import FormCard from '../../../components/shared/FormCard';
import FormField from '../../../components/shared/FormField';
import IconButton from '../../../components/shared/IconButton';

import { PIN_ICONS } from './icons';
import Point from './Point';

// Styling
import './Location.scss';

const TITLE = <><FontAwesomeIcon icon={faCircleDot} aria-hidden="true" />Location</>;

// A tab's handle: the pin's icon and its name
function pinLabel(subkey, text) {
  return <>
    <FontAwesomeIcon icon={PIN_ICONS[subkey]} className={`location-pin ${subkey}`} aria-hidden="true" />
    {text}
  </>;
}

export default function Location({ errors, event, dispatch, goToFunc, map }) {
  const start = event?.location?.start;
  const end = event?.location?.end;

  if (event.from_bulk) {
    return (
      <FormCard title={TITLE} className="event-location-card">
        <FormField label="Segment" plainLabel>
          <p className="event-field-text">{event.location.start.name}</p>
        </FormField>
      </FormCard>
    );
  }

  const endError = !end?.name && errors['End location'];

  // A road or landmarks still being looked up are filled in on the pin they were asked for
  const isPending = [start, end].some((point) => point?.name === 'pending' || point?.pending?.size > 0);

  return (
    <FormCard
      title={TITLE}
      className="event-location-card"
      actions={<>
        { end?.name && !isPending &&
          <button
            type="button"
            className="event-text-link"
            onClick={() => dispatch({ type: 'swap locations', start: end, end: start })}
          >
            <FontAwesomeIcon icon={faArrowRightArrowLeft} aria-hidden="true" />
            Swap pins
          </button>
        }

        <IconButton
          icon={faLocationCrosshairs}
          label="Zoom to include all points"
          variant="small"
          onClick={() => goToFunc([start?.coords, end?.coords])} />
      </>}>

      { endError &&
        <p className="ride-field-message ride-field-error event-location-error" data-invalid="" tabIndex={-1}>
          {endError}
        </p>
      }

      <Tabs
        label='Location'
        className='location-tabs'
        hideSingleTabHandle={true}
        errors={{ start: start.name === 'error', end: end?.name === 'error' }}>
        <Tabs.Tab name='start' label={pinLabel('start', 'Start location')}>
          <Point key={event.id} point={start} dispatch={dispatch} goToFunc={goToFunc} subkey='start' map={map} />
        </Tabs.Tab>

        { end?.name &&
          <Tabs.Tab name='end' label={pinLabel('end', 'End location')}>
            <Point key={event.id} point={end} dispatch={dispatch} goToFunc={goToFunc} subkey='end' map={map} />
          </Tabs.Tab>
        }
      </Tabs>
    </FormCard>
  );
}
