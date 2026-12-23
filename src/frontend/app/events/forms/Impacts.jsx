import { useSelector } from 'react-redux';

import Select from 'react-select';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCircleExclamation } from '@fortawesome/pro-regular-svg-icons';

import { DraggableRows } from '../shared';
import FormCard from '../../components/shared/FormCard';
import { FORM_SELECT_COMPONENTS } from '../../components/shared/FormField';
import { selectAllTrafficImpacts } from '../../slices/trafficImpacts';

function Impact({ id, index, item, change, current, itemsSource=[] }) {
  return (
    <div className={`event-impact-select ${item.closed ? 'closed' : ''}`}>
      <Select
        name={`impact`}
        aria-label={`Traffic impact ${index + 1}`}
        className="form-select"
        classNamePrefix="form-select"
        components={FORM_SELECT_COMPONENTS}
        placeholder="Select one"
        value={id ? [{ value: id, label: item.label, closed: item.closed }] : null}
        options={ itemsSource.filter((item) => (
            item.id !== id && !current.includes(item.id)
          )).map((item) => ({ value: item.id, label: item.label, closed: item.closed }))
        }
        onChange={(changed) => { change(id, { id: changed.value, label: changed.label, closed: changed.closed }) }}
      />

      { item.closed &&
        <FontAwesomeIcon icon={faCircleExclamation} className="event-impact-closed-icon" aria-hidden="true" />
      }
    </div>
  );
}

// Under a closure impact's row
function closedNote(item) {
  if (!item.closed) { return null; }

  return (
    <p className="event-impact-closed">
      <FontAwesomeIcon icon={faCircleExclamation} aria-hidden="true" />
      <span>Event will display as <strong>closed</strong> on DriveBC</span>
    </p>
  );
}

export default function Impacts({ event, dispatch }) {
  const impacts = useSelector(selectAllTrafficImpacts);

  return (
    <FormCard title="Traffic impact" className="event-impacts-card">
      <DraggableRows
        label="Traffic Impacts"
        rowName="traffic impact"
        limit={10}
        itemsSource={impacts}
        Child={Impact}
        items={event.impacts || []}
        dispatch={dispatch}
        section={'impacts'}
        rowFooter={closedNote}
      />
    </FormCard>
  );
}
