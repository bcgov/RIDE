// React
import { useEffect, useId, useState } from "react";

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faChevronDown, faCircleExclamation } from '@fortawesome/pro-regular-svg-icons';
import { Menu, MenuButton, MenuItem, MenuItems } from '@headlessui/react'

// Internal imports
import TruncatedText from './TruncatedText';

// Styling
import './dropdown.scss';

const showMenu = (menu) => menu?.scrollIntoView({ block: 'nearest' });

// Dropdown of plain values or of objects with a name (and sortingOrder). Give it a fixed
// width where something is beside it, so that nothing moves with the option chosen.
// Props:
//   label: text at the left; leave it out when the label is elsewhere, and name the
//     button with aria-label or aria-labelledby
//   items, value: the options and the selected one
//   handler: called with the option chosen
//   placeholder: text while nothing is selected
//   error: error text under the button; also turns the button red
//   disabled
//   size: 'small' (32px, default), 'medium' (36px) or 'large' (40px)
//   scrollToMenu: scrolls the menu into view as it opens, for a dropdown in a scrolling panel
//   extraClasses: classes on the wrapper
//   aria-describedby, tabIndex
// https://headlessui.com/react/menu
export default function RIDEDropdown(props) {
  /* Setup */
  // Props
  const {
    label, extraClasses, items, handler, value, placeholder, error, disabled, size = 'small', scrollToMenu,
    'aria-label': ariaLabel, 'aria-labelledby': labelledBy, 'aria-describedby': describedBy,
    tabIndex,
  } = props;

  const baseId = useId();
  const labelId = `${baseId}-label`;
  const valueId = `${baseId}-value`;
  const errorId = `${baseId}-error`;

  /* Hooks */
  // States
  const [ selected, setSelected ] = useState(value || null);

  // Effects
  useEffect(() => {
    setSelected(value);
  }, [value]);

  /* Helpers */
  const getDisplayText = (target) => {
    if (!target) return '';

    let res = '';
    if (target.sortingOrder) {
      res += target.sortingOrder;
    }

    if (target.name) {
      if (res.length) {
        res += " - ";
      }

      res += target.name
    }

    return res ? res : target.toString();
  }

  /* Rendering */
  const text = getDisplayText(selected);

  // The button is named by its label and its value
  const nameId = labelledBy || (label && labelId) || (ariaLabel && labelId);

  // Main Component
  return (
    <Menu as="div" className={`ride-dropdown ride-dropdown--${size} ${extraClasses || ''}`}>
      {label &&
        <p id={labelId} className={'ride-dropdown-label'}>{label}</p>
      }

      {!label && ariaLabel &&
        <span id={labelId} hidden>{ariaLabel}</span>
      }

      <div className={'ride-dropdown-control'}>
        <MenuButton
          disabled={disabled || !items?.length}
          tabIndex={tabIndex}
          className="ride-dropdown-button"
          data-invalid={error ? '' : undefined}
          aria-labelledby={nameId ? `${nameId} ${valueId}` : undefined}
          aria-describedby={[describedBy, error && errorId].filter(Boolean).join(' ') || undefined}>
          <span id={valueId} className={`selected-text ${text ? '' : 'placeholder'}`}>
            <TruncatedText>{text || placeholder}</TruncatedText>
          </span>

          {error &&
            <FontAwesomeIcon icon={faCircleExclamation} aria-hidden="true" className="ride-dropdown-error-icon" />
          }

          <FontAwesomeIcon icon={faChevronDown} aria-hidden="true" className="ride-dropdown-icon" />
        </MenuButton>

        {items &&
          <MenuItems ref={scrollToMenu ? showMenu : undefined} transition className={`ride-dropdown-menu`}>
            <div className="ride-dropdown-items-wrapper">
              {items.map((item, index) => (
                <MenuItem key={index}>
                  <button
                    type="button"
                    className={`ride-dropdown-item ${getDisplayText(item) === text ? 'selected' : ''}`}
                    onClick={() => {
                      setSelected(item);
                      if (handler) {
                        handler(item);
                      }
                    }}>
                    {getDisplayText(item)}
                  </button>
                </MenuItem>
              ))}
            </div>
          </MenuItems>
        }

        {error &&
          <p id={errorId} className={'ride-dropdown-error'}>{error}</p>
        }
      </div>
    </Menu>
  )
}
