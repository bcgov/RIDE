// Internal imports
import FormCard from '../../components/shared/FormCard';
import { FieldSelect } from '../../components/shared/FormField';

export default function Delays({ event, dispatch }) {
  return (
    <FormCard title="Estimated delay" className="event-delays-card" bodyClassName="event-delays-body">
      <input
        type="text"
        inputMode="numeric"
        className="ride-field-input event-delays-amount"
        aria-label="Estimated delay"
        defaultValue={event.delays.amount}
        onBlur={(e) => dispatch({ type: 'set', value: { amount: e.target.value, section: 'delays' }})}
      />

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
    </FormCard>
  );
}
