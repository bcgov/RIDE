// React
import { useId, useState } from 'react';

// External imports
import { Input } from '@headlessui/react';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCircleExclamation } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import FormCard from '../../components/shared/FormCard';
import FormField from '../../components/shared/FormField';

// Props:
//   showExternal: adds the optional external link field
export default function AdditionalMessaging({ event, dispatch, errors, showExternal }) {
  const [text, setText] = useState(event.additional || '');
  const error = errors?.additional;

  const textId = useId();
  const errorId = `${textId}-error`;

  const change = (e) => {
    setText(e.target.value.substring(0, 400))
  }

  return (
    <FormCard
      className="event-additional-card"
      bodyClassName="event-additional-body"
      title={<label htmlFor={textId}>Additional information</label>}
      actions={
        <span className={`event-additional-count ${text.length === 400 ? 'at-limit' : ''}`}>{text.length}/400</span>
      }>
      <div className="ride-field" data-invalid={error ? '' : undefined}>
        <textarea
          id={textId}
          name="additional"
          className="ride-field-input"
          aria-invalid={!!error || undefined}
          aria-describedby={error ? errorId : undefined}
          onChange={change}
          onBlur={(e) => dispatch({ type: 'set additional', value: e.target.value })}
          value={text}
        />

        { error &&
          <p id={errorId} className="ride-field-message ride-field-error">
            <FontAwesomeIcon icon={faCircleExclamation} aria-hidden="true" />
            {error}
          </p>
        }
      </div>

      { showExternal &&
        <FormField label="Optional external link" error={errors?.external}>
          <Input
            type="text"
            className="ride-field-input"
            invalid={!!errors?.external}
            defaultValue={event.external.url}
            onBlur={(e) => dispatch({ type: 'set', value: { url: e.target.value, section: 'external' }})}
            placeholder="https://example.com/"
          />
        </FormField>
      }
    </FormCard>
  );
}
