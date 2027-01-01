import { useEffect, useId, useRef, useState } from 'react';

import { useSelector } from 'react-redux';
import { faCirclePlus } from '@fortawesome/pro-regular-svg-icons';

import { DraggableRows } from '../shared';
import Button from '../../components/shared/Button';
import FormCard from '../../components/shared/FormCard';
import { FormSelect } from '../../components/shared/FormField';
import { selectAllConditions } from '../../slices/conditions';

const MAX_CONDITIONS = 10;

function Condition({ id, index, item, change, current, itemsSource=[], errorId }) {
  return (
    <FormSelect
      name={`impact ${id}`}
      aria-label={`Condition ${index + 1}`}
      errorId={errorId}
      placeholder="Select one"
      value={id ? { value: id, label: item.label } : null}
      options={ itemsSource.filter((item) => (
          item.id === id || !current.includes(item.id)
        )).map((item) => ({ value: item.id, label: item.label }))
      }
      onChange={(changed) => { change(id, { id: changed.value, label: changed.label }) }}
    />
  );
}

export default function Conditions({ errors, event, dispatch }) {
  const conditions = useSelector(selectAllConditions);
  const [adding, setAdding] = useState(false);
  const fieldRef = useRef();
  const errorId = useId();

  // The blank row shows with no conditions yet, or once asked for
  const showBlank = adding || event.conditions.length === 0;

  const focusLast = () => {
    [...fieldRef.current.querySelectorAll('.form-select__input')].at(-1).focus();
  };

  useEffect(() => {
    if (adding) { focusLast(); }
  }, [adding]);

  // Moves to the blank row, whether new or already there
  const addCondition = () => {
    if (showBlank) {
      focusLast();
    } else {
      setAdding(true);
    }
  };

  const onRowChange = (action) => {
    // An id of 0 is the blank row, now filled in
    if (action.type === 'update list' && action.id === 0) { setAdding(false); }
    dispatch(action);
  };

  const error = event.conditions.length === 0 ? errors['Conditions'] : null;

  return (
    <FormCard title="Conditions" className="event-conditions-card">
      <div className="ride-field" ref={fieldRef} data-invalid={error ? '' : undefined}>
        <DraggableRows
          label="Conditions"
          rowName="condition"
          limit={MAX_CONDITIONS}
          itemsSource={conditions}
          Child={Condition}
          items={event.conditions || []}
          dispatch={onRowChange}
          section={'conditions'}
          noBlank={!showBlank}
          errorId={error ? errorId : undefined}
          className="event-condition-rows"
        />

        { error &&
          <p id={errorId} className="ride-field-message ride-field-error">
            {error}
          </p>
        }

        { event.conditions.length < MAX_CONDITIONS &&
          <Button
            variant="tertiary"
            icon={faCirclePlus}
            className="event-condition-add"
            onClick={addCondition}>
            Add condition
          </Button>
        }
      </div>
    </FormCard>
  );
}
