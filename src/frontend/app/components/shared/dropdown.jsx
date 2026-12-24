// React
import { useEffect, useState } from "react";

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faChevronDown } from '@fortawesome/pro-regular-svg-icons';
import { Menu, MenuButton, MenuItem, MenuItems } from '@headlessui/react'

// Styling
import './dropdown.scss';

// https://headlessui.com/react/menu
export default function RIDEDropdown(props) {
  /* Setup */
  // Props
  const { label, extraClasses, items, handler, value, disabled } = props;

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
  // Main Component
  return (
    <Menu as="div" className={`ride-dropdown ${extraClasses || ''}`}>
      <p className={'ride-dropdown-label'}>{label}</p>

      <MenuButton disabled={disabled || !items?.length} className="ride-dropdown-button">
        <span className={'selected-text'}>{getDisplayText(selected)}</span>
        <FontAwesomeIcon icon={faChevronDown} aria-hidden="true" className="ride-dropdown-icon" />
      </MenuButton>

      {items &&
        <MenuItems transition className={`ride-dropdown-menu`}>
          <div className="ride-dropdown-items-wrapper">
            {items.map((item, index) => (
              <MenuItem key={index}>
                {/* DBC22-8083: not a "#" link, which adds a browser history entry per choice */}
                <button type="button" className="ride-dropdown-item" onClick={() => {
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
    </Menu>
  )
}
