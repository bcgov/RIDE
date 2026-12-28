import Select from 'react-select';

import { RestrictionsList } from '../references';
import { DraggableRows } from '../shared';
import FormCard from '../../components/shared/FormCard';
import { FORM_SELECT_COMPONENTS } from '../../components/shared/FormField';


function Restriction({ id, index, item, change, update, current, }) {
  const { formLabel = item.label, placeholder } = RestrictionsList.find(
    (restriction) => item.id > 0 && restriction.label === item.label
  ) || {};

  // Type and value side by side
  return (
    <div className={`event-restriction-fields ${id ? '' : 'blank'}`}>
      <Select
        name={`restriction ${id}`}
        aria-label={`Restriction ${index + 1}`}
        className="form-select"
        classNamePrefix="form-select"
        components={FORM_SELECT_COMPONENTS}
        placeholder="Select one"
        value={id ? [{ value: id, label: formLabel }] : null}
        options={ RestrictionsList.filter((item) => (
            item.id > 0 && item.id !== id && !current.includes(item.id)
          )).map((item) => ({ value: item.id, label: item.formLabel || item.label, savedLabel: item.label }))
        }
          onChange={(changed) => { change(id, { id: changed.value, label: changed.savedLabel }) }}
      />
      <input
        // name={`${item.label} text ${id}`}
        key={`${item.label} text ${id}`}
        type="text"
        className="ride-field-input"
        aria-label={id ? `${formLabel} value` : 'Restriction value'}
        defaultValue={item.text}
        disabled={id === 0}
        onBlur={(e) => update(id, {text: e.target.value}) }
        autoComplete="off"
        placeholder={placeholder}
      />
    </div>
  );
}

export default function Restrictions({ event, dispatch }) {
  return (
    <FormCard title="Restrictions" className="event-restrictions-card">
      <DraggableRows
        label="Restrictions"
        rowName="restriction"
        itemsSource={RestrictionsList}
        Child={Restriction}
        items={event.restrictions || []}
        section='restrictions'
        dispatch={dispatch}
        nextField=".ride-field-input"
        className="event-restriction-rows"
      />
    </FormCard>
  );
}
