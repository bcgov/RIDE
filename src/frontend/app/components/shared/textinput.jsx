// External imports
import { Field, Label, Input, Description } from '@headlessui/react'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCircleExclamation } from '@fortawesome/pro-regular-svg-icons';

// Styling
import './textinput.scss'

// https://headlessui.com/react/input
export default function RIDETextInput(props) {
  /* Setup */
  // Props
  const {
    id, label, extraClasses, value, handler, maxLength,
    placeholder, error, description, inputRef, onMouseDown, readOnly,
  } = props;

  /* Rendering */
  // Main Component
  return (
    <div className={`ride-textinput ${extraClasses || ''}`}>
      <Field className={'ride-textinput-container'}>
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
