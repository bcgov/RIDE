// React
import { useId } from 'react';

// Internal imports
import Tooltip from './Tooltip';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';

// Styling
import './IconButton.scss';

// Round icon-only button with a hover tooltip.
// Props:
//   icon: Font Awesome icon definition
//   label: accessible name, and the tooltip text unless `tooltip` is given
//   tooltip: tooltip text when it should differ from the label. Also read as its description,
//     unless the label starts with it
//   variant: 'ghost' (36px, no fill until hover; default), 'flyout' (36px, off-white fill)
//            or 'small' (24px, off-white fill)
//   pressed: sets aria-pressed when a boolean
//   disabled: greyed out but still focusable, so its tooltip can say why
//   onClick, className, buttonRef; any other props go on the <button>
export default function IconButton(props) {
  /* Setup */
  // Props
  const {
    icon, label, tooltip = label, variant = 'ghost', pressed, disabled,
    onClick, className, buttonRef, ...rest
  } = props;

  const descriptionId = useId();
  const described = tooltip && !label.startsWith(tooltip);

  /* Rendering */
  // Main Component
  return (
    <Tooltip text={tooltip}>
      <button
        {...rest}
        ref={buttonRef}
        type="button"
        className={`ride-icon-btn ride-icon-btn--${variant} ${className || ''}`}
        aria-label={label}
        aria-describedby={described ? descriptionId : undefined}
        aria-pressed={typeof pressed === 'boolean' ? pressed : undefined}
        aria-disabled={disabled || undefined}
        onClick={(e) => {
          if (!disabled && onClick) { onClick(e); }
        }}>
        <FontAwesomeIcon icon={icon} aria-hidden="true" />

        {described &&
          <span id={descriptionId} hidden>{tooltip}</span>
        }
      </button>
    </Tooltip>
  );
}
