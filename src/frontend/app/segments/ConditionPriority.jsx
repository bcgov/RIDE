// React
import { useEffect, useId, useRef } from 'react';

// External imports
import { useSelector } from 'react-redux';
import { faGripDots } from '@fortawesome/pro-solid-svg-icons';

// Internal imports
import FormCard from '../components/shared/FormCard';
import { FormSelect } from '../components/shared/FormField';
import { DraggableRows } from '../events/shared';
import { selectAllConditions } from '../slices/conditions';

// The condition of a row, or the empty dropdown that adds one (id 0)
function ConditionSelect({ id, index, item, change, current, itemsSource, errorId }) {
  return (
    <FormSelect
      aria-label={id ? `Condition ${index + 1}` : 'Add a condition'}
      errorId={errorId}
      placeholder="Add a condition"
      value={id ? { value: id, label: item.label } : null}
      options={itemsSource
        .filter((condition) => condition.id === id || !current.includes(condition.id))
        .map((condition) => ({ value: condition.id, label: condition.label }))
      }
      onChange={(changed) => change(id, { id: changed.value, label: changed.label })} />
  );
}

function renderRow({ index, isBlank, grip, remove, children }) {
  if (isBlank) {
    return <div className="rcs-condition-add" tabIndex={-1}>{children}</div>;
  }

  return (
    <div className="rcs-condition">
      {grip}
      <span className="rcs-condition-number">{index + 1}.</span>
      <div className="rcs-condition-name">{children}</div>
      {index === 0 && <span className="rcs-condition-pill">Title</span>}
      {remove}
    </div>
  );
}

// Card with the conditions in order; the first is the title DriveBC shows
export default function ConditionPriority({ errors, event, dispatch }) {
  /* Hooks */
  const cardRef = useRef();
  const errorId = useId();
  const conditions = useSelector(selectAllConditions);

  const count = event.conditions.length;
  useEffect(() => {
    // A click on the last row's X takes the focus away with it. Escape needs it in the panel
    if (document.activeElement === document.body) {
      cardRef.current.querySelector('.rcs-condition-add')?.focus({ preventScroll: true });
    }
  }, [count]);

  /* Rendering */
  const error = count === 0 && errors['Conditions'];

  // Main Component
  return (
    <FormCard title="Condition priority" heading="h3">
      <p className="rcs-hint">Top condition is shown as the title of the condition to DriveBC users.</p>

      <div className="ride-field" ref={cardRef} data-invalid={error ? '' : undefined}>
        <DraggableRows
          label="Conditions"
          rowName="condition"
          className="rcs-conditions"
          gripIcon={faGripDots}
          limit={10}
          itemsSource={conditions}
          Child={ConditionSelect}
          items={event.conditions}
          dispatch={dispatch}
          section="conditions"
          errorId={error ? errorId : undefined}
          renderRow={renderRow} />

        {error &&
          <p id={errorId} className="ride-field-message ride-field-error">
            {error}
          </p>
        }
      </div>
    </FormCard>
  );
}
