// External imports
import { Field, Label, Input, Description } from '@headlessui/react'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCircleExclamation } from '@fortawesome/pro-regular-svg-icons';

// Styling
import './textinput.scss'

// Text field with its label at the left. For a label above, use FormField.
// Props:
//   id, label, value, maxLength, placeholder, inputRef
//   handler: called with the new text
//   error: error text under the field; also turns the field red
//   description: hint under the field
//   disabled
//   readOnly: the text can't be changed, but keeps its look and can take the focus
//   onMouseDown: called with the event, before the field takes the focus
//   size: 'small' (32px, default), 'medium' (36px) or 'large' (40px)
//   extraClasses: classes on the wrapper
// https://headlessui.com/react/input
export default function RIDETextInput(props) {
  /* Setup */
  // Props
  const {
    id, label, extraClasses, value, handler, maxLength,
    placeholder, error, description, disabled, readOnly, onMouseDown, size = 'small', inputRef,
  } = props;

  /* Rendering */
  // Main Component
  return (
    <div className={`ride-textinput ride-textinput--${size} ${extraClasses || ''}`}>
      <Field className={'ride-textinput-container'} disabled={disabled}>
        {/* Field links the label to its own id, so a given id needs htmlFor */}
        <Label className={'ride-textinput-label'} htmlFor={id}>{label}</Label>

        <div className={'ride-textinput-control'}>
          <Input
            id={id}
            ref={inputRef}
            className={'ride-textinput-input'}
            value={value}
            onChange={(e) => handler(e.target.value)}
            onMouseDown={onMouseDown}
            maxLength={maxLength}
            placeholder={placeholder}
            readOnly={readOnly}
            invalid={!!error} />

          {error &&
            <FontAwesomeIcon icon={faCircleExclamation} className={'ride-textinput-icon'} aria-hidden="true" />
          }
        </div>

        {error &&
          <Description className={'ride-textinput-message ride-textinput-error'}>{error}</Description>
        }

        {description &&
          <Description className={'ride-textinput-message'}>{description}</Description>
        }
      </Field>
    </div>
  );
}
