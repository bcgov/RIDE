// External imports
import { Field, Label, Radio, RadioGroup } from '@headlessui/react';

// Styling
import './RadioTiles.scss';

// Headless RadioGroup sets aria-labelledby and aria-describedby from labels inside it,
// over any passed in, so labels from outside (a FormField) are set on its element here
function TilesGroup(props) {
  const { labelledBy, describedBy, ...rest } = props;

  return (
    <div
      {...rest}
      aria-labelledby={labelledBy || rest['aria-labelledby']}
      aria-describedby={describedBy || rest['aria-describedby']} />
  );
}

// Row of radio tiles (Form / radio item): 32px tiles with a 12px radio and a label.
// Props:
//   options: [{ value, label, disabled }]
//   value: the selected value
//   onChange: called with the newly selected value
//   disabled: disables the whole group
//   className; any other props (aria-label, aria-labelledby, aria-describedby, name)
//     go on the Headless RadioGroup
// https://headlessui.com/react/radio-group
export default function RadioTiles(props) {
  /* Setup */
  // Props
  const {
    options, value, onChange, disabled, className,
    'aria-labelledby': labelledBy, 'aria-describedby': describedBy, ...rest
  } = props;

  /* Rendering */
  // Main Component
  return (
    <RadioGroup
      {...rest}
      as={TilesGroup}
      labelledBy={labelledBy}
      describedBy={describedBy}
      className={`ride-radio-tiles ${className || ''}`}
      value={value}
      onChange={onChange}
      disabled={disabled}>
      {options.map((option) => (
        <Field key={option.value} className="ride-radio-tile" disabled={disabled || option.disabled}>
          <Radio value={option.value} className="ride-radio-tile-radio" />
          {/* Stretched over the tile, so a click anywhere on it selects */}
          <Label className="ride-radio-tile-label">{option.label}</Label>
        </Field>
      ))}
    </RadioGroup>
  );
}
