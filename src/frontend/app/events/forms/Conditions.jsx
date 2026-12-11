import Select from 'react-select';
import { useSelector } from 'react-redux';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCircleExclamation } from '@fortawesome/pro-regular-svg-icons';

import { DraggableRows } from '../shared';
import FormCard from '../../components/shared/FormCard';
import { FORM_SELECT_COMPONENTS } from '../../components/shared/FormField';
import { selectAllConditions } from '../../slices/conditions';

function Condition({ id, index, item, change, current, itemsSource=[]}) {
  return (
    <Select
      name={`impact ${id}`}
      aria-label={`Condition ${index + 1}`}
      className="form-select"
      classNamePrefix="form-select"
      components={FORM_SELECT_COMPONENTS}
      placeholder="Select one"
      value={id ? [{ value: id, label: item.label }] : null}
      options={ itemsSource.filter((item) => (
          item.id !== id && !current.includes(item.id)
        )).map((item) => ({ value: item.id, label: item.label }))
      }
      onChange={(changed) => { change(id, { id: changed.value, label: changed.label }) }}
    ></Select>
  );
}

// Props:
//   caption: optional hint at the top of the card
export default function Conditions({ errors, event, dispatch, caption }) {
  const conditions = useSelector(selectAllConditions);
  const error = event.conditions.length === 0 ? errors['Conditions'] : null;

  return (
    <FormCard title="Conditions" className="event-conditions-card">
      { caption &&
        <p className="event-card-hint">{caption}</p>
      }

      <div className="ride-field" data-invalid={error ? '' : undefined}>
        <DraggableRows
          label="Conditions"
          rowName="condition"
          limit={10}
          itemsSource={conditions}
          Child={Condition}
          items={event.conditions || []}
          dispatch={dispatch}
          section={'conditions'}
        />

        { error &&
          <p className="ride-field-message ride-field-error">
            <FontAwesomeIcon icon={faCircleExclamation} aria-hidden="true" />
            {error}
          </p>
        }
      </div>
    </FormCard>
  );
}
