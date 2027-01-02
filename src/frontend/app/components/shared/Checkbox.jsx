// External imports
import { Checkbox as HeadlessCheckbox } from '@headlessui/react';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCheck, faMinus } from '@fortawesome/pro-solid-svg-icons';

// Styling
import './checkbox.scss';

// One checkbox with its label, as a row that fills blue when checked.
// Props:
//   checked, disabled
//   indeterminate: a dash, for a "select all" with only some selected
//   onChange: called with the new checked value
//   children: the label; without one, give an aria-label
//   size: 'small' (24px), 'medium' (32px, default) or 'large' (40px)
//   plain: only the box and label, with no row (as in a table)
//   invalid: red box
//   className and any other props go on the checkbox
// https://headlessui.com/react/checkbox
export default function Checkbox(props) {
  /* Setup */
  // Props
  const { checked, indeterminate, size = 'medium', plain, invalid, className, children, ...rest } = props;

  const classes = [
    'checkbox-container',
    `checkbox-container--${size}`,
    plain && 'checkbox-container--plain',
    className,
  ].filter(Boolean).join(' ');

  /* Rendering */
  // Main Component
  return (
    <HeadlessCheckbox
      {...rest}
      className={classes}
      checked={checked}
      indeterminate={indeterminate}
      data-invalid={invalid ? '' : undefined}>
      <span className="checkbox">
        {(checked || indeterminate) &&
          <FontAwesomeIcon icon={indeterminate ? faMinus : faCheck} aria-hidden="true" />
        }
      </span>

      {children &&
        <span className="checkbox-label">{children}</span>
      }
    </HeadlessCheckbox>
  );
}
