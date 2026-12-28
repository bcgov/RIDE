// React
import { useId } from 'react';

// External imports
import { Field, Label, Description, Input, Select } from '@headlessui/react';
import { components } from 'react-select';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faChevronDown, faCircleExclamation } from '@fortawesome/pro-regular-svg-icons';

// Styling
import './FormField.scss';

// Shown by FormField.scss while the FormField around it has an error
function ErrorIcon() {
  return <FontAwesomeIcon icon={faCircleExclamation} className="ride-field-error-icon" aria-hidden="true" />;
}

// react-select's chevron, as a Font Awesome icon, after the error icon
function ChevronIndicator(props) {
  return (
    <>
      <ErrorIcon />

      <components.DropdownIndicator {...props}>
        <FontAwesomeIcon icon={faChevronDown} aria-hidden="true" />
      </components.DropdownIndicator>
    </>
  );
}

// react-select marks every Escape as used. With its list closed the key is for what is around
// it, such as a panel that closes
function SelectContainer(props) {
  const { innerProps, selectProps } = props;
  const onKeyDown = (e) => {
    if (e.key !== 'Escape' || selectProps.menuIsOpen) { innerProps.onKeyDown(e); }
  };

  return <components.SelectContainer {...props} innerProps={{ ...innerProps, onKeyDown }} />;
}

// Pass as `components` to a react-select with classNamePrefix "form-select"
export const FORM_SELECT_COMPONENTS = {
  DropdownIndicator: ChevronIndicator, IndicatorSeparator: null, SelectContainer,
};

// Text field in the form field style, with an icon when its FormField has an error.
// A field that can't have an error can use the ride-field-input class alone.
// Props: as ('textarea' for a plain text area; the Headless Input by default) and
//   className; any other props go on the control
// https://headlessui.com/react/input
export function FieldInput(props) {
  /* Setup */
  // Props
  const { as: Control = Input, className, ...rest } = props;

  /* Rendering */
  // Main Component
  return (
    <span className="ride-field-control">
      <Control {...rest} className={`ride-field-input ${className || ''}`} />
      <ErrorIcon />
    </span>
  );
}

// Native dropdown in the form field style, with its chevron. Inside a FormField
// the Headless Select is wired to the label and messages.
// Props: className on the wrapper; any other props go on the <select>
// https://headlessui.com/react/select
export function FieldSelect(props) {
  /* Setup */
  // Props
  const { className, children, ...rest } = props;

  /* Rendering */
  // Main Component
  return (
    <span className={`ride-field-select ${className || ''}`}>
      <Select {...rest} className="ride-field-select-control">
        {children}
      </Select>

      <ErrorIcon />
      <FontAwesomeIcon icon={faChevronDown} className="ride-field-select-icon" aria-hidden="true" />
    </span>
  );
}

// Labelled form field: label 8px above the control, then a hint and an error line.
// Props:
//   label: the label text
//   htmlFor: the control's id, for controls that are not Headless UI ones
//   plainLabel: the label is plain text, not a <label>, as there is no single control
//     for it: a group that names itself with labelId, or read-only text. On by default
//     when children is a function and there is no htmlFor
//   aside: optional content at the right of the label row (a count, a link)
//   description: optional hint under the control
//   error: error text; also marks the field with data-invalid
//   disabled: passed to the Headless Field
//   children: the control. Headless Input, Select and Textarea are wired to the
//     label and messages; for other controls pass a function, which gets
//     { labelId, describedBy } to set aria-labelledby and aria-describedby
//   className
// https://headlessui.com/react/field
export default function FormField(props) {
  /* Setup */
  // Props
  const {
    label, htmlFor, aside, description, error, disabled, children, className,
    plainLabel = typeof children === 'function' && !htmlFor,
  } = props;

  const baseId = useId();
  const labelId = `${baseId}-label`;
  const descriptionId = `${baseId}-description`;
  const errorId = `${baseId}-error`;

  const describedBy = [description && descriptionId, error && errorId].filter(Boolean).join(' ') || undefined;

  // A Headless Label points at the field's control id, which no element has without a control
  const labelNode = plainLabel ?
    <span id={labelId} className="ride-field-label">{label}</span> :
    <Label id={labelId} className="ride-field-label" htmlFor={htmlFor}>{label}</Label>;

  /* Rendering */
  // Main Component
  return (
    <Field
      className={`ride-field ${className || ''}`}
      disabled={disabled}
      data-invalid={error ? '' : undefined}>
      {aside ?
        <div className="ride-field-label-row">
          {labelNode}
          {aside}
        </div> :

        labelNode
      }

      {typeof children === 'function' ? children({ labelId, describedBy }) : children}

      {description &&
        <Description id={descriptionId} className="ride-field-message">{description}</Description>
      }

      {error &&
        <Description id={errorId} className="ride-field-message ride-field-error">
          {error}
        </Description>
      }
    </Field>
  );
}
