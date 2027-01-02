// React
import { useId, useLayoutEffect, useRef, useState } from "react";

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faChevronDown, faCircleExclamation } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import Spinner from './spinner';
import Tooltip from './Tooltip';

// Styling
import './dropdown.scss';

const getDisplayText = (item) => {
  if (!item) { return ''; }
  return [item.sortingOrder, item.name].filter(Boolean).join(' - ') || item.toString();
};

// Whether the chosen text is cut off, which a select doesn't tell
const isTextCut = (select) => {
  const { font, paddingLeft, paddingRight } = getComputedStyle(select);
  const context = document.createElement('canvas').getContext('2d');
  context.font = font;
  const width = context.measureText(select.selectedOptions[0]?.text || '').width;
  return width > select.clientWidth - Number.parseFloat(paddingLeft) - Number.parseFloat(paddingRight);
};

// Dropdown of plain values or of objects with a name (and sortingOrder). Give it a fixed
// width where something is beside it, so that nothing moves with the option chosen. A native
// select: it opens at what is chosen, and says so to screen readers. The browser draws its list.
// Props:
//   label: text at the left; leave it out when the label is elsewhere, and name the
//     control with aria-label or aria-labelledby
//   items, value: the options and the selected one
//   handler: called with the option chosen
//   placeholder: text while nothing is selected
//   error: error text under the control; also turns it red
//   disabled
//   busy: its options are being looked up. It shows a spinner, and keeps the focus
//   size: 'small' (32px, default), 'medium' (36px) or 'large' (40px)
//   extraClasses: classes on the wrapper
//   aria-describedby, tabIndex
export default function RIDEDropdown(props) {
  /* Setup */
  // Props
  const {
    label, extraClasses, items, handler, value, placeholder, error, disabled, busy, size = 'small',
    'aria-label': ariaLabel, 'aria-labelledby': labelledBy, 'aria-describedby': describedBy,
    tabIndex,
  } = props;

  const baseId = useId();
  const labelId = `${baseId}-label`;
  const errorId = `${baseId}-error`;

  // Refs
  const selectRef = useRef();

  // States
  const [ isCut, setIsCut ] = useState(false);

  /* Helpers */
  const text = getDisplayText(value);

  // The items by their text. Of two with the same text, which no one could tell apart, the first
  const options = new Map();
  ((!busy && items) || []).forEach((item) => {
    const itemText = getDisplayText(item);
    if (!options.has(itemText)) { options.set(itemText, item); }
  });
  const isListed = options.has(text);

  /* Hooks */
  // Effects
  // WebKit says nothing of a choice in the same place of the list as the one before it. When the
  // options move while the select has the focus, a new focus makes it forget that place
  useLayoutEffect(() => {
    const select = selectRef.current;
    if (document.activeElement !== select) { return; }
    select.blur();
    select.focus({ preventScroll: true });
  }, [isListed, busy]);

  /* Handlers */
  const choose = (e) => {
    const item = options.get(e.target.value);
    if (item !== undefined) { handler?.(item); }
  };

  const measure = (e) => setIsCut(isTextCut(e.currentTarget));

  /* Rendering */
  // Main Component
  return (
    <div className={`ride-dropdown ride-dropdown--${size} ${extraClasses || ''}`}>
      {label &&
        <p id={labelId} className={'ride-dropdown-label'}>{label}</p>
      }

      <div className={'ride-dropdown-control'}>
        {/* The whole text when it is cut off */}
        <Tooltip text={isCut ? text : ''}>
          <select
            ref={selectRef}
            className={`ride-dropdown-select ${text ? '' : 'placeholder'}`}
            value={text}
            disabled={disabled || (!busy && !options.size)}
            tabIndex={tabIndex}
            aria-label={label || labelledBy ? undefined : ariaLabel}
            aria-labelledby={labelledBy || (label ? labelId : undefined)}
            aria-describedby={[describedBy, error && errorId].filter(Boolean).join(' ') || undefined}
            aria-invalid={error ? true : undefined}
            data-invalid={error ? '' : undefined}
            aria-busy={busy || undefined}
            onPointerEnter={measure}
            onFocus={measure}
            onChange={choose}>

            {/* What is shown while it isn't one of the options */}
            {!isListed &&
              <option value={text} disabled hidden>{text || placeholder}</option>
            }

            {[...options.keys()].map((itemText) => (
              <option key={itemText} value={itemText}>{itemText}</option>
            ))}
          </select>
        </Tooltip>

        {error &&
          <FontAwesomeIcon icon={faCircleExclamation} aria-hidden="true" className="ride-dropdown-error-icon" />
        }

        {busy
          ? <span className="ride-dropdown-icon"><Spinner size="sm" label="" /></span>
          : <FontAwesomeIcon icon={faChevronDown} aria-hidden="true" className="ride-dropdown-icon" />
        }

        {error &&
          <p id={errorId} className={'ride-dropdown-error'}>{error}</p>
        }
      </div>
    </div>
  )
}
