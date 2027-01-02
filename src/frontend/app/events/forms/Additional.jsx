// React
import { useId, useState } from 'react';

// Internal imports
import FormCard from '../../components/shared/FormCard';
import FormField, { FieldInput } from '../../components/shared/FormField';

// Props:
//   title, heading: the card's heading and its element, as in FormCard
//   hint: a line under the field
//   showExternal: adds the optional external link field
export default function AdditionalMessaging({ title = 'Additional information', heading, hint, event, dispatch, errors, showExternal }) {
  const [text, setText] = useState(event.additional || '');
  const [typing, setTyping] = useState(false);  // text is changed and not in the event yet

  // Goes with the first change to the text: going on blur, it would move the fields
  // under the mouse and lose the click
  const error = !typing && errors?.additional;

  const textId = useId();
  const errorId = `${textId}-error`;
  const hintId = `${textId}-hint`;
  const describedBy = [error && errorId, hint && hintId].filter(Boolean).join(' ');

  const change = (e) => {
    setText(e.target.value.substring(0, 400));
    setTyping(true);
  }

  const leave = (e) => {
    setTyping(false);
    dispatch({ type: 'set additional', value: e.target.value });
  }

  return (
    <FormCard
      className="event-additional-card"
      bodyClassName="event-additional-body"
      title={<label htmlFor={textId}>{title}</label>}
      heading={heading}
      actions={
        <span className={`event-additional-count ${text.length === 400 ? 'at-limit' : ''}`}>{text.length}/400</span>
      }>
      <div className="ride-field" data-invalid={error ? '' : undefined}>
        <FieldInput
          as="textarea"
          id={textId}
          name="additional"
          aria-invalid={!!error || undefined}
          aria-describedby={describedBy || undefined}
          onChange={change}
          onBlur={leave}
          value={text}
        />

        { error &&
          <p id={errorId} className="ride-field-message ride-field-error">
            {error}
          </p>
        }

        { hint && <p id={hintId} className="ride-field-message">{hint}</p> }
      </div>

      { showExternal &&
        <FormField label="Optional external link" error={errors?.external}>
          <FieldInput
            type="text"
            invalid={!!errors?.external}
            defaultValue={event.external.url}
            onBlur={(e) => dispatch({ type: 'set', value: { url: e.target.value, section: 'external' }})}
            placeholder="https://www.drivebc.ca"
          />
        </FormField>
      }
    </FormCard>
  );
}
