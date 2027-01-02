// React
import { useId, useState } from 'react';

// Internal imports
import { isDelayAmount } from '../delays';
import FormCard from '../../components/shared/FormCard';
import { FieldInput, FieldSelect } from '../../components/shared/FormField';

export default function Delays({ event, dispatch }) {
  // Checked as it is typed: an error that comes or goes on blur would move the fields under
  // the mouse and lose the click
  const [text, setText] = useState(String(event.delays.amount ?? ''));
  const invalid = !isDelayAmount(text);

  const errorId = useId();

  return (
    <FormCard title="Estimated delay" className="event-delays-card" bodyClassName="event-delays-body">
      <div className="event-delays-fields">
        <div className="ride-field event-delays-amount" data-invalid={invalid ? '' : undefined}>
          <FieldInput
            type="text"
            inputMode="numeric"
            maxLength={5}
            aria-label="Estimated delay"
            aria-describedby={invalid ? errorId : undefined}
            invalid={invalid}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onBlur={(e) => dispatch({ type: 'set', value: { amount: e.target.value.trim(), section: 'delays' }})}
          />
        </div>

        <FieldSelect
          aria-label="Delay unit"
          className="event-delays-unit"
          defaultValue={event.delays.unit}
          onChange={(e) => dispatch({ type: 'set', value: { unit: e.target.value, section: 'delays' }})}
        >
          <option value="minutes">minutes</option>
          <option value="hours">hours</option>
          <option value="days">days</option>
        </FieldSelect>
      </div>

      { invalid &&
        <p id={errorId} className="ride-field-message ride-field-error">
          Enter a whole number, such as 20
        </p>
      }
    </FormCard>
  );
}
