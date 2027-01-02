// External imports
import { Field, Label, Switch as HeadlessSwitch } from '@headlessui/react';

// Styling
import './Switch.scss';

// On/off switch, with its label beside it.
// Props:
//   checked, disabled
//   onChange: called with the new value
//   pending: a request is running. Greyed out and ignores clicks, but keeps focus
//   label: the label; without one, give an aria-label (Headless UI overwrites aria-labelledby)
//   labelBefore: label at the left of the switch, not the right
//   size: 'small' (20px wide), 'medium' (28px, default) or 'large' (40px);
//     --switch-width in the page's CSS gives it another width
//   className: on the wrapper; any other props go on the switch
// https://headlessui.com/react/switch
export default function Switch(props) {
  /* Setup */
  // Props
  const {
    checked, onChange, disabled, pending, label, labelBefore, size = 'medium', className, ...rest
  } = props;

  const classes = [
    'ride-switch-field',
    labelBefore && 'ride-switch-field--before',
    className,
  ].filter(Boolean).join(' ');

  /* Handlers */
  const change = (value) => {
    if (!pending) { onChange?.(value); }
  };

  /* Rendering */
  // Main Component
  return (
    <Field className={classes} disabled={disabled} data-pending={pending ? '' : undefined}>
      <HeadlessSwitch
        {...rest}
        className={`ride-switch ride-switch--${size}`}
        checked={checked}
        onChange={change}
        aria-disabled={pending || undefined}
        aria-busy={pending || undefined}>
        <span className="ride-switch-handle" />
      </HeadlessSwitch>

      {label &&
        <Label className="ride-switch-label" htmlFor={rest.id}>{label}</Label>
      }
    </Field>
  );
}
