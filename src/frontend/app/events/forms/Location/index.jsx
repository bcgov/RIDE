// React
import 'react';

// External imports
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import {
  faArrowRightArrowLeft, faCircleExclamation, faLocationCrosshairs,
} from '@fortawesome/pro-regular-svg-icons';
import { faCircleDot } from '@fortawesome/pro-solid-svg-icons';

// Internal imports
import Tabs from '../../../shared/Tabs';
import FormCard from '../../../components/shared/FormCard';
import FormField from '../../../components/shared/FormField';
import IconButton from '../../../components/shared/IconButton';

import Point from './Point';

const TITLE = <><FontAwesomeIcon icon={faCircleDot} aria-hidden="true" />Location</>;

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

  return (
    <FormCard
      title={TITLE}
      className="event-location-card"
      actions={<>
        { end?.name &&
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
        <p className="ride-field-message ride-field-error event-location-error" data-invalid="">
          <FontAwesomeIcon icon={faCircleExclamation} aria-hidden="true" />
          {endError}
        </p>
      }

      <Tabs hideSingleTabHandle={true} errors={{ start: start.name === 'error', end: end?.name === 'error' }}>
        <Tabs.Tab name='start' label='Start location'>
          <Point point={start} dispatch={dispatch} goToFunc={goToFunc} subkey='start' map={map} />
        </Tabs.Tab>

        { end?.name &&
          <Tabs.Tab name='end' label='End location'>
            <Point point={end} dispatch={dispatch} goToFunc={goToFunc} subkey='end' map={map} />
          </Tabs.Tab>
        }
      </Tabs>
    </FormCard>
  );
}
