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

// Radio tiles (Form / radio item) in a row that wraps, or stacked.
// Props:
//   options: [{ value, label, disabled }]
//   value: the selected value
//   onChange: called with the newly selected value
//   disabled: disables the whole group
//   invalid: red radios, for a FormField with an error
//   size: 'medium' (32px, default) or 'large' (40px)
//   gap: 'medium' (12px, default) or 'small' (8px) between the tiles of a row
//   stacked: one tile per line, each as wide as the group
//   className; any other props (aria-label, aria-labelledby, aria-describedby, name)
//     go on the Headless RadioGroup
// https://headlessui.com/react/radio-group
export default function RadioTiles(props) {
  /* Setup */
  // Props
  const {
    options, value, onChange, disabled, invalid, size = 'medium', gap = 'medium', stacked, className,
    'aria-labelledby': labelledBy, 'aria-describedby': describedBy, ...rest
  } = props;

  const classes = [
    'ride-radio-tiles',
    size === 'large' && 'ride-radio-tiles--large',
    gap === 'small' && 'ride-radio-tiles--gap-small',
    stacked && 'ride-radio-tiles--stacked',
    className,
  ].filter(Boolean).join(' ');

  /* Rendering */
  // Main Component
  return (
    <RadioGroup
      {...rest}
      as={TilesGroup}
      labelledBy={labelledBy}
      describedBy={describedBy}
      aria-invalid={invalid || undefined}
      className={classes}
      value={value}
      onChange={onChange}
      disabled={disabled}>
      {options.map((option) => (
        <Field key={option.value} className="ride-radio-tile" disabled={disabled || option.disabled}>
          {/* Stretched over the tile, so a click anywhere on it selects */}
          <Radio value={option.value} className="ride-radio-tile-radio" />
          <Label className="ride-radio-tile-label">{option.label}</Label>
        </Field>
      ))}
    </RadioGroup>
  );
}
