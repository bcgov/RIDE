// React
import { useId, useRef } from 'react';

// External imports
import Select, { components } from 'react-select';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faChevronDown } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import { FORM_CATEGORIES, FORM_CATEGORY_PHRASE, FORM_PHRASES, PHRASES_LOOKUP } from "../references";
import FormCard from '../../components/shared/FormCard';
import FormField, { FieldSelect } from '../../components/shared/FormField';
import RadioTiles from '../../components/shared/RadioTiles';

const SEVERITIES = [
  { value: 'Minor', label: 'Minor (30- min)' },
  { value: 'Major', label: 'Major (30+ min)' },
];

// react-select's chevron, as a Font Awesome icon
function ChevronIndicator(props) {
  return (
    <components.DropdownIndicator {...props}>
      <FontAwesomeIcon icon={faChevronDown} aria-hidden="true" />
    </components.DropdownIndicator>
  );
}

const SELECT_COMPONENTS = { DropdownIndicator: ChevronIndicator, IndicatorSeparator: null };

// Props:
//   lockedCategory: when set, Category is fixed and shows as this text
export default function Details({ errors, event, dispatch, lockedCategory }) {
  const catRef = useRef();
  const sitRef = useRef();
  const categoryId = useId();
  const situationId = useId();

  return (
    <FormCard title="Event details" className="event-details-card">
      <FormField label="Direction" error={errors.direction}>
        <FieldSelect
          name="direction"
          defaultValue={event.details.direction}
          invalid={!!errors.direction}
          onChange={(e) => dispatch({ type: 'set', value: { section: 'details', direction: e.target.value }})}
        >
          <option>Both directions</option>
          <option>Northbound</option>
          <option>Eastbound</option>
          <option>Southbound</option>
          <option>Westbound</option>
        </FieldSelect>
      </FormField>

      <FormField label="Delay severity" error={errors.severity}>
        {({ labelId, describedBy }) => (
          <RadioTiles
            name="severity"
            aria-labelledby={labelId}
            aria-describedby={describedBy}
            options={SEVERITIES}
            value={event.details.severity}
            onChange={(value) => {
              if (value === event.details.severity) { return; }
              dispatch({ type: 'set severity', value });
            }}
          />
        )}
      </FormField>

      { lockedCategory
        ? <FormField label="Category">
            <p className="event-details-locked">{lockedCategory}</p>
          </FormField>

        : <FormField label="Category" htmlFor={categoryId} error={errors.category}>
            {({ describedBy }) => (
              <Select
                ref={catRef}
                inputId={categoryId}
                className="form-select"
                classNamePrefix="form-select"
                components={SELECT_COMPONENTS}
                aria-invalid={!!errors.category}
                aria-errormessage={errors.category ? describedBy : undefined}
                value={[{ value: event.details.category, label: event.details.category }]}
                onChange={(changed, action) => {
                  if (action.action === 'clear' || changed.value === event.details.category) { return; }
                  sitRef.current.clearValue();
                  dispatch({ type: 'set category', value: changed.value });
                }}
                options={FORM_CATEGORIES[event.type].map((cat) => ({
                  value: cat, label: cat,
                }))}
              />
            )}
          </FormField>
      }

      <FormField label="Situation" htmlFor={situationId} error={errors.situation}>
        {({ describedBy }) => (
          <Select
            ref={sitRef}
            inputId={situationId}
            className="form-select"
            classNamePrefix="form-select"
            components={SELECT_COMPONENTS}
            aria-invalid={!!errors.situation}
            aria-errormessage={errors.situation ? describedBy : undefined}
            value={[{ value: event.details.situation, label: PHRASES_LOOKUP[event.details.situation] }]}
            placeholder=""
            onChange={(changed, action) => {
              if (action.action === 'clear') { return; }
              dispatch({ type: 'set situation', value: changed.value, previous: event.details.situation })
            }}
            options={(FORM_CATEGORY_PHRASE[event.type][event.details.category] || FORM_PHRASES[event.type]).map((item) => (
              { value: item.id, label: item.phrase }
            ))}
          />
        )}
      </FormField>
    </FormCard>
  );
}
